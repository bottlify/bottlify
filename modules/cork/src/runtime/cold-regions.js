/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Letting go of the regions this executor no longer runs. A relinked module holds what a
 * load ran beside what a level's frames run, so nearly every module has a region that runs
 * and would be held whole for it: Doom 3 held 78 MB of modules and entered regions of 34 in
 * ten seconds. A region not entered for `quietWindows` windows of the entered marks is let go
 * to the store, and what is left of the modules it lay in moves to a new one, built on a
 * translator, where that halves them.
 */

/** @typedef {import('./state.js').RegionRecord} RegionRecord */

/** A region let go and asked for again stays twice as long each time, up to this often. */
const LONGER_MOST = 5;
/** The regions looked at, and those let go, at a call: each some half a millisecond of the
 * thread a frame waits for, where a level's load leaves thousands. */
const LOOKED_AT = 256, LET_GO_AT = 128;

/**
 * @typedef {{ held: import('./state.js').Held, warm: RegionRecord[], cold: RegionRecord[],
 *     given: number }} HalfCold  a module: its regions still run, its quiet ones, and the wasm
 *     bytes it would give back
 */

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createColdRegions(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { settings } = /** @type {import('./state.js').Base} */ (state);
    const { counts, goneRegions, heldModules, relinkChunk, relinking, retireModule,
        sharedModules, sweepHeat, translatorReady, unpublish } = rt;
    /** The modules this window's look has still to go over, null once it is through.
     * @type {IterableIterator<import('./state.js').Held> | null} */
    let looking = null;
    /** Whether another window ended meanwhile. */
    let again = false;
    /** The modules found half cold by the last look, the most to give first once it is
     * through. One is found once: what is in it after a relink, that could not move.
     * @type {HalfCold[]} */
    let found = [];
    /** The regions on their way out. @type {RegionRecord[]} */
    let leaving = [];

    /** @param {RegionRecord} record */
    const isCold = record=>(record.quiet ?? 0) > settings.quietWindows
        * 2 ** Math.min(goneRegions.times(record), LONGER_MOST);

    /** What a region is of its module: the bytes of the guest's code it holds, once counted.
     * @param {RegionRecord} record */
    const sizeOf = record=>{
        if (record.size === undefined)
        {
            record.size = 0;
            for (const [start, end] of rt.facts.spans(record.facts))
            {
                record.size += end - start;
            }
        }
        return record.size;
    };

    /** A window of the entered marks is over: the held regions are looked at from the next
     * call on (`coldWork`). */
    const endQuietWindow = ()=>{
        if (settings.quietWindows > 0)
        {
            sharedModules?.sweep(rt.nowMs(), settings.quietWindows * settings.enteredMs);
            again = true;
        }
    };

    /** A module's regions have run in the window just over or are quiet for one more. The
     * first window of a region counts for nothing, as it began within it. One quiet whole
     * goes, which needs no translator. @param {import('./state.js').Held} held */
    const look = held=>{
        /** @type {RegionRecord[]} */
        const cold = [];
        /** @type {RegionRecord[]} */
        const warm = [];
        let total = 0, kept = 0;
        for (const record of held.records)
        {
            record.quiet = rt.entered.lately(record.entry) ? 0 : (record.quiet ?? -1) + 1;
            const bytes = sizeOf(record), quiet = isCold(record);
            total += bytes;
            kept += quiet ? 0 : bytes;
            (quiet ? cold : warm).push(record);
        }
        if (warm.length === 0)
        {
            retireModule(held);
            letGo(cold);
            counts.evictions++;
            counts.evictedRegions += cold.length;
            counts.coldGiven += held.bytes;
        }
        else if (!held.emptied)
        {
            // A function no region runs is as dead: they are counted, their bytes are not.
            const running = held.functions > 0
                ? Math.min(1, held.records.size / held.functions) : 1;
            const given = held.bytes * (1 - (total > 0 ? running * kept / total : 0));
            if (given >= held.bytes / 2)
            {
                found.push({ held, warm, cold, given });
            }
        }
    };
    /** @param {RegionRecord[]} cold */
    const letGo = cold=>{
        counts.coldRegions += cold.length;
        leaving = leaving.length > 0 ? [...leaving, ...cold] : cold;
    };

    /** A call's part of the look and of the letting go. */
    const coldWork = ()=>{
        if (looking === null && again)
        {
            again = false;
            found = [];
            looking = heldModules.values();
        }
        for (let seen = 0; looking !== null && seen < LOOKED_AT;)
        {
            const { value: held, done } = looking.next();
            if (done)
            {
                looking = null;
                found.sort((a, b)=>b.given - a.given);
                break;
            }
            seen += held.records.size;
            if (settings.relinkAfter > 0)
            {
                sweepHeat(held.records);
            }
            look(held);
        }
        if (leaving.length > 0)
        {
            // Those a store into their code took meanwhile are gone already.
            const part = leaving.splice(0, LET_GO_AT).filter(record=>rt.regions.has(record));
            goneRegions.note(part);
            unpublish(part);
        }
    };

    /** Whether enough is quiet to have a translator come for it, where none is here. */
    const coldDue = ()=>looking === null && found.length > 0
        && found.reduce((sum, { given })=>sum + given, 0) >= settings.worthTranslator;

    /**
     * One relink of the modules half cold, as many as one new module may hold the rest of:
     * their quiet regions are on their way out, and the rest runs where it is until it is moved
     * between slices. Only where a translator builds it, and none while another relink is out
     * or what the last one left is still leaving, so no two generations of old code stand at
     * once.
     *
     * @param {any} store @returns {boolean} whether a relink went out
     */
    const coldStep = store=>{
        if (looking !== null || found.length === 0 || leaving.length > 0 || relinking()
            || !translatorReady())
        {
            return false;
        }
        /** @type {HalfCold[]} */
        const taken = [], rest = [];
        let moved = 0, given = 0;
        for (const module of found)
        {
            // Since the look a module may have gone, and regions of one that stands.
            module.warm = module.warm.filter(record=>record.held === module.held);
            if (module.warm.length === 0)
            {
                continue;
            }
            if (moved > 0 && moved + module.warm.length > settings.relinkRegions)
            {
                rest.push(module);
                continue;
            }
            taken.push(module);
            moved += module.warm.length;
            given += module.given;
        }
        found = rest;
        if (given === 0 || given < settings.leastGiven)
        {
            found = [];
            return false;
        }
        for (const { held, cold } of taken)
        {
            held.emptied = true;
            letGo(cold);
        }
        counts.coldRelinks++;
        counts.coldGiven += Math.round(given);
        return relinkChunk(taken.flatMap(({ warm })=>warm), store);
    };
    return { endQuietWindow, coldWork, coldDue, coldStep };
}
