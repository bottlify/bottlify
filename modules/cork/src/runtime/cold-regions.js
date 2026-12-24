/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Letting go of the regions this executor no longer runs. A relinked module holds what a
 * load ran beside what a level's frames run, so nearly every module has a region that runs
 * and is held whole (`evictCold`): Doom 3 held 78 MB of modules and entered regions of 34 in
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
        translatorReady, unpublish } = rt;
    /** Whether a window ended since every module was last found with too little to give. */
    let due = false;

    /** @param {RegionRecord} record */
    const isCold = record=>(record.quiet ?? 0) > settings.quietWindows
        * 2 ** Math.min(evictedKeys.get(keyOf(record.entry, record.entryTop)) ?? 0, LONGER_MOST);

    /** A window of the entered marks is over: each held region has run in it or is quiet for
     * one more. The first of a region counts for nothing, as it began within it. */
    const endQuietWindow = ()=>{
        if (!(settings.quietWindows > 0))
        {
            return;
        }
        for (const { records } of heldModules.values())
        {
            for (const record of records)
            {
                record.quiet = rt.entered.lately(record.entry) ? 0 : (record.quiet ?? -1) + 1;
            }
        }
        due = true;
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
        for (const { held, cold, warm } of taken)
        {
            held.emptied = true;
            counts.coldRegions += cold.length;
            if (warm.length === 0)
            {
                evict(held);
                continue;
            }
            noteEvicted(cold);
            unpublish(cold);
        }
        counts.coldRelinks += moved > 0 ? 1 : 0;
        counts.coldGiven += Math.round(given);
        return relinkChunk(taken.flatMap(({ warm })=>warm), store);
    };
    return { endQuietWindow, coldStep };
}
