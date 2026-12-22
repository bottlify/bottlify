/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How long ago the held regions were last entered (`enteredMs`, a run under observation):
 * the byte each region sets as it is entered (`usedAt`) is read and cleared once a window.
 * It says what of the held code a program still runs, and what letting the rest go would
 * cost: the entries that came back, by the windows they had been idle.
 */

import { Tables, usedAt, usedSlot } from './layout.js';

/** The ages told apart, in windows: up to each, then older. */
const AGES = Object.freeze([1, 2, 4, 8, 16]);

/** @param {number} age  in windows, 1 the last one ended @returns {string} */
const ageName = age=>{
    const most = AGES.find(one=>age <= one);
    return most === undefined ? 'older' : String(most);
};

/** @returns {Record<string, number>} */
const perAge = ()=>Object.fromEntries([...AGES.map(String), 'older', 'never'].map(name=>[name, 0]));

/**
 * @param {{ layout: import('../../../core/src/layers/cpu/engine.js').StateLayout,
 *     bytes: () => Uint8Array, nowMs: () => number, everyMs: number,
 *     heldModules: Map<unknown, import('./state.js').Held>,
 *     spansOf: (record: import('./state.js').RegionRecord) => Iterable<[number, number]> }} env
 *     bytes: the memory the entered bytes lie in
 */
export function createEntered({ layout, bytes, nowMs, everyMs, heldModules, spansOf }){
    const at = usedAt(layout);
    /** The window each bucket was last entered in, from 1; 0 for never. */
    const last = new Uint16Array(Tables.USED_SIZE);
    /** Entries that came back after so many windows without one. */
    const returned = perAge();
    let windows = 0;
    let since = nowMs();

    const read = ()=>{
        const memory = bytes();
        windows++;
        for (let slot = 0; slot < last.length; slot++)
        {
            if (Atomics.load(memory, at + slot) === 0)
            {
                continue;
            }
            Atomics.store(memory, at + slot, 0);
            const idle = windows - last[slot] - 1;
            if (last[slot] !== 0 && idle > 0)
            {
                returned[ageName(idle)]++;
            }
            last[slot] = windows;
        }
    };
    /** @param {import('./state.js').RegionRecord} record */
    const ageOf = ({ entry })=>{
        const seen = last[usedSlot(entry)];
        return seen === 0 ? 'never' : ageName(windows - seen + 1);
    };
    return {
        /** Reads the window that ended, where one did: between slices. */
        step(){
            if (nowMs() - since >= everyMs)
            {
                since = nowMs();
                read();
            }
        },
        /** Whether a window before this one saw the region at `entry` entered. @param {number} entry */
        before: entry=>last[usedSlot(entry)] !== 0,
        /**
         * The held regions and their wasm bytes by age, each module's bytes shared out by the
         * guest code its regions hold, what no region has any more apart (`dead`); and the
         * modules, the largest first, with the share of each last entered in every age.
         */
        report(){
            const regions = perAge();
            const held = perAge();
            let dead = 0;
            const modules = [];
            for (const { bytes: size, functions, records } of heldModules.values())
            {
                const live = functions > 0 ? size * Math.min(1, records.size / functions) : size;
                dead += size - live;
                const own = perAge();
                const weights = new Map();
                let total = 0;
                for (const record of records)
                {
                    let weight = 1;
                    for (const [start, end] of spansOf(record))
                    {
                        weight += end - start;
                    }
                    weights.set(record, weight);
                    total += weight;
                }
                for (const [record, weight] of weights)
                {
                    const age = ageOf(record);
                    regions[age]++;
                    own[age] += live * weight / total;
                }
                for (const age of Object.keys(own))
                {
                    held[age] += own[age];
                    own[age] = Math.round(own[age]);
                }
                modules.push({ bytes: size, regions: records.size, functions, byAge: own });
            }
            modules.sort((a, b)=>b.bytes - a.bytes);
            for (const age of Object.keys(held))
            {
                held[age] = Math.round(held[age]);
            }
            return { windowMs: everyMs, windows, regions, bytes: held, dead: Math.round(dead),
                returned: { ...returned }, modules: modules.slice(0, 16) };
        },
    };
}
