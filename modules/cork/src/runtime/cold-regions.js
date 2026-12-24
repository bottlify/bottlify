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

import { keyOf } from './entries.js';

/** @typedef {import('./state.js').RegionRecord} RegionRecord */

/** A region let go and asked for again stays twice as long each time, up to this often. */
const LONGER_MOST = 5;

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createColdRegions(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { settings } = /** @type {import('./state.js').Base} */ (state);
    const { counts, evict, evictedKeys, heldModules, noteEvicted, relinkChunk, relinking,
        sharedModules, sweepHeat, translatorReady, unpublish } = rt;
    /** Whether a window ended since every module was last found with too little to give. */
    let due = false;
    /** What the modules half cold would give back, counted once a window; -1 until it is. */
    let worth = -1;

    /** @param {RegionRecord} record */
    const isCold = record=>(record.quiet ?? 0) > settings.quietWindows
        * 2 ** Math.min(evictedKeys.get(keyOf(record.entry, record.entryTop)) ?? 0, LONGER_MOST);

    /** A window of the entered marks is over: each held region has run in it or is quiet for
     * one more, and the modules with none that is not quiet long enough go. The first window
     * of a region counts for nothing, as it began within it. */
    const endQuietWindow = ()=>{
        if (!(settings.quietWindows > 0))
        {
            return;
        }
        if (settings.relinkAfter > 0)
        {
            sweepHeat();
        }
        sharedModules?.sweep(rt.nowMs(), settings.quietWindows * settings.enteredMs);
        for (const held of [...heldModules.values()])
        {
            let cold = true;
            for (const record of held.records)
            {
                record.quiet = rt.entered.lately(record.entry) ? 0 : (record.quiet ?? -1) + 1;
                cold &&= isCold(record);
            }
            // One quiet whole needs no translator to go.
            if (cold)
            {
                counts.coldRegions += held.records.size;
                counts.coldGiven += held.bytes;
                evict(held);
            }
        }
        due = true;
        worth = -1;
    };
    /** Whether enough is quiet to have a translator come for it, where none is here. */
    const coldDue = ()=>{
        if (due && worth < 0)
        {
            worth = halfCold().reduce((sum, { given })=>sum + given, 0);
        }
        return due && worth > 0 && worth >= settings.worthTranslator;
    };

    /** The modules at least half of whose bytes no region here needs, the most to give first:
     * their regions still run, those let go, and the bytes given back. One is taken once: what
     * is in it after that, a relink could not move. */
    const halfCold = ()=>{
        const modules = [];
        for (const held of heldModules.values())
        {
            if (held.emptied)
            {
                continue;
            }
            /** @type {RegionRecord[]} */
            const cold = [], warm = [];
            let total = 0, kept = 0;
            for (const record of held.records)
            {
                let bytes = 0;
                for (const [start, end] of rt.facts.spans(record.facts))
                {
                    bytes += end - start;
                }
                total += bytes;
                if (isCold(record))
                {
                    cold.push(record);
                }
                else
                {
                    warm.push(record);
                    kept += bytes;
                }
            }
            // A function no region runs is as dead: they are counted, their bytes are not.
            const running = held.functions > 0
                ? Math.min(1, held.records.size / held.functions) : 1;
            const given = held.bytes * (1 - (total > 0 ? running * kept / total : 0));
            if (given >= held.bytes / 2)
            {
                modules.push({ held, cold, warm, given });
            }
        }
        return modules.sort((a, b)=>b.given - a.given);
    };

    /**
     * One relink of the modules half cold, as many as one new module may hold the rest of:
     * their cold regions are let go at once, and the rest runs where it is until it is moved
     * between slices. Only where a translator builds it, and none while another relink is
     * out, so no two generations of old code stand at once.
     *
     * @param {any} store @returns {boolean} whether a relink went out
     */
    const coldStep = store=>{
        if (!due || relinking() || !translatorReady())
        {
            return false;
        }
        /** @type {ReturnType<typeof halfCold>} */
        const taken = [];
        let moved = 0, given = 0;
        for (const module of halfCold())
        {
            if (moved > 0 && moved + module.warm.length > settings.relinkRegions)
            {
                continue;
            }
            taken.push(module);
            moved += module.warm.length;
            given += module.given;
        }
        if (given === 0 || given < settings.leastGiven)
        {
            due = false;
            return false;
        }
        for (const { held, cold } of taken)
        {
            held.emptied = true;
            counts.coldRegions += cold.length;
            noteEvicted(cold);
            unpublish(cold);
        }
        counts.coldRelinks++;
        counts.coldGiven += Math.round(given);
        return relinkChunk(taken.flatMap(({ warm })=>warm), store);
    };
    return { endQuietWindow, coldDue, coldStep };
}
