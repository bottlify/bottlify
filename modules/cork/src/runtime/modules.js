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

import { MACHINE_OF } from './known-code.js';
import { TIER_SLOT } from '../emit/module.js';
import { createModuleFlow } from './module-flow.js';
import { mathImports, slottedMath } from '../emit/math-imports.js';
import { MATH_SLOT_AT } from './state-places.js';
import { buildHelpersModule } from '../emit/helpers.js';
import { trimBodyBuffers } from '../wasm/encoder.js';
import { tellsCollected, whenCollected } from './collected.js';
import { createGoneRegions } from './gone-regions.js';
import { RowList } from './row-list.js';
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
export const WORK_INSTRUCTIONS_PER_MS = 1e6;

/** A batch's or a relink's export of each region's function (`emit-built.js`). */
const REGION_EXPORT = /^r\d+$/;

/** The region functions an instance exports: asked of the compiled module, the engine makes a
 * list of its exports, an object each. @param {WebAssembly.Instance} instance */
function regionFunctions(instance){
    let count = 0;
    for (const name in instance.exports)
    {
        count += REGION_EXPORT.test(name) ? 1 : 0;
    }
    return count;
}

/** The modules counted by a host (`codeCount`): one that runtimes of this thread share is one code. */
const countedForAll = new WeakSet();
/** @param {{ give(bytes: number, born: number): void }} compiled
 * @param {{ bytes: number, born: number }} of */
const giveCompiled = (compiled, { bytes, born })=>compiled.give(bytes, born);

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
    const { baseGlobals, clock, emitWidth, entries, imports, layout, leaveOut, memory,
        rangeParam, resumable, settings, sharedMemory, sharesStore, table, view
    } = /** @type {import('./state.js').Base} */ (state);
    const { counts, refused } = rt;
    /** The runtime's own work as a clock, in milliseconds (`WORK_INSTRUCTIONS_PER_MS`). */
    const workMs = ()=>rt.corkRetired / WORK_INSTRUCTIONS_PER_MS;
    /** Whether regions are entered through a doorstep (`addDoorstep`). */
    const enters = table !== null && settings.doorstep !== false;
    /**
     * What every region module is given: the runtime's memory, table and host calls, `Math`'s
     * functions, and the helpers, a module of their own over this memory. One object for all,
     * made with the first: an engine reads it as it links, and one a module was all garbage.
     * @type {{ env: Record<string, WebAssembly.ImportValue> } | null}
     */
    let given = null;
    const allImports = ()=>{
        if (given === null)
        {
            const helpers = new WebAssembly.Module(
                /** @type {Uint8Array<ArrayBuffer>} */ (buildHelpersModule(layout, sharedMemory,
                    enters ? { width: emitWidth, range: rangeParam } : null, table !== null)));
            given = { env: { memory, rdtsc: imports.rdtsc ?? (()=>{}), ...mathImports(),
                trap: /** @type {WebAssembly.ImportValue} */ (imports.trap),
                ...new WebAssembly.Instance(helpers,
                    { env: { memory, ...enters ? { table } : {} },
                        math: slottedMath(view, layout.regs + MATH_SLOT_AT) }).exports,
                ...table ? { table } : {}, ...baseGlobals } };
        }
        return given;
    };
    /** @param {() => WebAssembly.Instance} linked  the module's own instance, once it is made */
    const importsOf = linked=>(rt.transferChecks
        ? { env: { ...allImports().env, checkTransfer: rt.transferChecks.hook(linked) } }
        : allImports());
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
    /** The running region at each table index. */
    const recordAt = new RowList(/** @type {RegionRecord | undefined} */ (undefined));
    /** @type {Map<WebAssembly.Instance, Held>} */
    const heldModules = new Map();
    const flow = createModuleFlow(rt.nowMs);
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
    /** @type {WeakMap<WebAssembly.Instance, number>} */
    const instanceFunctions = new WeakMap();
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
        recordAt.set(index, undefined);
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
                if (index !== record.table && recordAt.get(index) !== undefined)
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
        for (let i = 0; i < record.slots.length; i++)
        {
            entries.retable(record.slots[i], fn, index);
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
            rt.madeLog?.died(record, 'moved');
            const bytes = held === undefined ? instanceBytes.get(instance) ?? 0 : 0;
            // Both are there, and the old one may go with this region.
            heldMost = Math.max(heldMost, heldBytes + bytes);
            leaveHeld(record);
            if (held === undefined)
            {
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
                const functions = instanceFunctions.get(instance) ?? regionFunctions(instance);
                held = { instance, bytes, functions, records: new Set(), ran: rt.corkRetired,
                    ranAt: workMs(), keepUntil: 0, wentTimes: 0, since: rt.nowMs(),
                    charged, sharedKey,
                    wholeKey: whole === null ? undefined : runs,
                    elsewhere: false,
                    taken: taken.has(instance),
                    entered: /** @type {WebAssembly.Global} */ (instance.exports.entered) };
                heldModules.set(instance, held);
                flow.made(bytes, functions);
                heldBytes += bytes;
                takenBytes += held.taken ? bytes : 0;
                setElsewhere(held, whole === 'paid');
            }
            held.records.add(record);
            held.wentTimes = Math.max(held.wentTimes, goneRegions.times(record));
            record.held = held;
            rt.madeLog?.placed(record);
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
            flow.gone(held.bytes);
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
    /** The whole charge of a module, where the executor that paid for its code let it go.
     * @param {Held} held */
    const takeUpCharge = held=>{
        if (!held.elsewhere || !(/** @type {NonNullable<typeof rt.codeShared>} */ (rt.codeShared))
            .payForModule(/** @type {string} */ (held.wholeKey)))
        {
            return;
        }
        setElsewhere(held, false);
        if (held.sharedKey !== undefined)
        {
            // The store's holder on this thread pays.
            return;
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
    };
    /** Such charges taken up at most a second later, by one of those that run the module still.
     * One let go on the way is not come to: no copy of the list is made for it. */
    const takeUpCharges = ()=>{
        const now = rt.nowMs();
        if (rt.codeShared === null || now - chargesAt < 1000)
        {
            return;
        }
        chargesAt = now;
        heldModules.forEach(takeUpCharge);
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
     * @param {RegionRecord[]} records @param {'unrun' | 'cold'} why */
    const letGo = (records, why)=>{
        goneRegions.note(records);
        const from = new Set(records.map(record=>record.held));
        rt.unpublish(records, why);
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
            counts.unrunCameBack++;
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
        records.forEach(rt.knownCode.gone);
        letGo(records, 'unrun');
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
        records.forEach(rt.knownCode.gone);
        letGo(records, 'cold');
        counts.evictions++;
        counts.evictedRegions += records.length;
    };

    /** Lets go every module held, as `evict` does, for a tool that weighs them: how many. */
    const letGoModules = ()=>{
        const all = [...heldModules.values()];
        all.forEach(evict);
        return all.length;
    };

    const heatWanted = ()=>settings.codeCount?.wanted() ?? 1;
    /** Whether the most of it was made for the program to find (`known-code.js`): it goes whole,
     * and for one such region among those that ran all their machine code stayed.
     * @param {Held} held */
    const isAwaited = held=>{
        let awaited = 0;
        // cold: once in a quarter of `coldMs` for each module nothing entered
        for (const record of held.records)
        {
            awaited += rt.knownCode.awaits(record) ? 1 : 0;
        }
        return awaited * 2 > held.records.size;
    };
    /** When the held modules were last swept (`evictCold`), on the runtime's work clock. */
    let sweptAt = -Infinity;
    /**
     * Lets go the modules none of whose functions has been entered for `coldMs` of
     * the runtime's own work (`workMs`): a program's load and menu code, which a
     * level's frames never reach again, left to the store rather than held for the
     * rest of the run. One with a region that was let go and came back is kept twice as long
     * for each time: code a program comes to seldom, and again, was thrown out and brought in at
     * every turn. Swept a quarter of `coldMs` apart, so one goes up to a quarter of `coldMs`
     * past its age; only between slices. Where the engine is short of room for machine code, the
     * sooner the shorter it is (`heatWanted`): what runs stays, and what does not gives it room.
     */
    const evictCold = ()=>{
        takeUpCharges();
        const after = settings.coldMs / Math.sqrt(heatWanted());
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
        rt.knownCode.holdNearest();
        // By the modules, as one goes whole: what regions wait for is weighed without the others.
        let kept = 0;
        for (const held of [...heldModules.values()])
        {
            if (now - held.ranAt < after * 2 ** held.wentTimes)
            {
                continue;
            }
            const machine = held.bytes * MACHINE_OF;
            if (isAwaited(held) && kept + machine <= rt.knownCode.room)
            {
                kept += machine;
                continue;
            }
            evict(held);
            counts.evictedCold++;
            counts.evictedColdBytes += held.bytes;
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
            /** @type {WebAssembly.Instance} */
            const instance = new WebAssembly.Instance(compiled, importsOf(()=>instance));
            const functions = regionFunctions(instance);
            if (!counted.has(compiled))
            {
                counted.add(compiled);
                lives.compiled++;
                lives.functions += functions;
                lives.bytes += bytes;
                whenCollected(compiled, countCollected, lives, { functions, bytes });
                if (settings.codeCount !== null && !countedForAll.has(compiled))
                {
                    countedForAll.add(compiled);
                    whenCollected(compiled, giveCompiled, settings.codeCount,
                        { bytes, born: settings.codeCount.take(bytes, workMs()) });
                }
            }
            counts.modules++;
            lives.instances++;
            whenCollected(instance, countCollected, lives, null);
            instanceBytes.set(instance, bytes);
            instanceFunctions.set(instance, functions);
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
    /**
     * A batch module another runtime sharing the store compiled, or undefined.
     * @param {string} key
     */
    const sharedModule = key=>{
        const one = sharedModules?.get(key, rt.nowMs());
        if (one === undefined)
        {
            return undefined;
        }
        counts.sharedModules++;
        compiledBytes.set(one.module, one.bytes);
        return one.module;
    };
    return {
        /** What came and went by the half minute (`module-flow.js`). */
        moduleFlow: ()=>flow.report(heldModules.size, heldBytes),
        workMs,
        /** How many times as hot as usual code is to be before it is translated. */
        heatWanted,
        /** Whether what runs may be made anew: not in the last fifteenth of the engine's room,
         * where the new code may get none and is then interpreted in place of the old, which the
         * engine frees only as it collects. */
        mayRemake: ()=>heatWanted() < 7,
        /** What `lives` counts, or null where the engine tells no collection. */
        moduleLives: ()=>(tellsCollected ? { ...lives } : null),
        /** The way into a region by its place in the table, or null (`enterRegion`). */
        doorstep: ()=>(enters ? /** @type {(label: number, budget: number, index: number) => number} */
            (allImports().env.enter) : null),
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
        letGo,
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
