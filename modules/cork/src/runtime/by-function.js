/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * by-function - regions formed by what a map knows of an image's functions (`code-map.js`):
 * hot code inside a function has the function formed from its start first (`functionStarts`),
 * and a region stops where another holds a block of the same function on no loop of it
 * (`functionStops`, `translated-once.js`). A map only says what to form together: where it
 * knows nothing, or the code is no longer the file's, code is formed as without one.
 */

import { functionAt, hasX87In, isLoopedIn, isWeakIn } from './code-map.js';
import { isFiles } from './code-maps.js';
import { keyOf } from './entries.js';

/** The candidates sent to their function's start, each once, at most. */
const SENT_CAP = 1 << 16;

/**
 * What a map knows, by a region's addresses; `least`: the bytes a region's stops by it leave
 * to others at least, or there are none; `stops`: how many it gave a region.
 * @typedef {{ functionOf: (address: number) => number, looped: (address: number) => boolean,
 *     weak: (address: number) => boolean, onX87: (address: number) => boolean,
 *     least: number, stops: number }} Known
 */

/**
 * @param {Uint8Array} map  lent, as the answer is @param {number} from  the image's address
 * @param {Int32Array} changed  (`isFiles`)
 * @param {number} codeBase  what the image's address has over the regions'
 * @param {number} least @returns {Known}
 */
export function knownBy(map, from, changed, codeBase, least){
    const base = from - codeBase;
    return {
        least,
        stops: 0,
        /** The start of the function whose block an address is, or -1. */
        functionOf(address){
            const start = address < base || !isFiles(changed, address + codeBase) ? -1
                : functionAt(map, address - base);
            return start < 0 ? -1 : start + base;
        },
        looped: address=>isLoopedIn(map, address - base),
        weak: address=>isWeakIn(map, address - base),
        onX87: address=>hasX87In(map, address - base),
    };
}

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createByFunction(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { barrenHas, counts, imageScans, inFlight, storedOwner, translatable } = rt;
    const { entries, settings } = /** @type {import('./state.js').Base} */ (state);
    /** @type {Set<number>} */
    const sent = new Set();
    const found = counts.byFunction;
    /**
     * The start of the function a candidate lies in, where that is to be formed first, or -1.
     * One known by data alone is code only once it has run. At another x87 top than an empty
     * stack's one on that stack would be formed as nobody enters it; one that is not is the
     * same code at each.
     *
     * @param {number} eip @param {number} top @param {Known | null} known
     */
    const startOf = (eip, top, known)=>{
        if (known === null)
        {
            return -1;
        }
        const start = known.functionOf(eip);
        if (start < 0)
        {
            found.unknown++;
            return -1;
        }
        if (start === eip || entries.entryOf(start, top) >= 0 || inFlight.has(keyOf(start, top))
            || barrenHas(start, top) || !translatable(start))
        {
            return -1;
        }
        if (top !== 0 && known.onX87(start))
        {
            found.otherTop++;
            return -1;
        }
        if (known.weak(start) && rt.seen !== null && !rt.seen(start))
        {
            found.notRun++;
            return -1;
        }
        return start;
    };
    const byRules = settings.functionStarts === true || settings.functionStops === true;
    return {
        byRules,
        /** Whether a region at `entry` is formed by its image's functions now: by a rule, and
         * with the image's map there. @param {number} entry */
        formsByMap: entry=>byRules && imageScans.known(entry, known=>known !== null),
        /**
         * A batch's candidates, each inside a function no region begins, once, behind the
         * function's start: the region from there answers for it, or it is formed after.
         *
         * @param {[number, number][]} batch @param {number} most
         * @returns {[number, number][]}
         */
        withStarts(batch, most){
            if (settings.functionStarts !== true)
            {
                return batch;
            }
            /** @type {[number, number][]} */
            const out = [];
            const there = new Set();
            batch.forEach(([key, eip], at)=>{
                const top = key % 16;
                const start = sent.has(key) || storedOwner(eip, top) >= 0
                    || out.length + batch.length - at >= most ? -1
                    : imageScans.known(eip, known=>startOf(eip, top, known));
                if (start >= 0)
                {
                    sent.size >= SENT_CAP && sent.clear();
                    sent.add(key);
                    if (!there.has(keyOf(start, top)))
                    {
                        found.starts++;
                        there.add(keyOf(start, top));
                        out.push([keyOf(start, top), start]);
                    }
                }
                if (!there.has(key))
                {
                    there.add(key);
                    out.push([key, eip]);
                }
            });
            return out;
        },
        /**
         * What `form` makes of a region at `entry`, given what is known of its image where
         * regions stop by it, null elsewhere.
         *
         * @template T @param {number} entry @param {(known: Known | null) => T} form
         * @returns {T}
         */
        stoppedBy: (entry, form)=>(settings.functionStops !== true ? form(null)
            : imageScans.known(entry, known=>{
                const made = form(known);
                noteStops(found, known);
                return made;
            })),
    };
}

/** Counts the stops a map gave a region. @param {{ stops: number, stopped: number }} into
 * @param {Known | null} known */
export function noteStops(into, known){
    into.stops += known?.stops ?? 0;
    into.stopped += known !== null && known.stops > 0 ? 1 : 0;
}
