/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * first-form - a region formed for the first time: stopped where other regions hold its code
 * and where its code never ran (`translated-once.js`). The engine's thread and a translator
 * both form here, each with its own way to the bytes and to what the running regions hold.
 */

import { releaseBlocks } from '../region.js';
import { stopsOf, unrunStops } from './translated-once.js';

/**
 * @typedef {import('../region.js').Region} Region
 * @typedef {Object} Surroundings
 * @property {(told: { stops?: number[], bases?: [number, number][] }, first: boolean)
 *     => Region} form  the region formed as told; `first`: before its bases are known
 * @property {((address: number) => boolean) | null} seen  whether the interpreters have jumped
 *     to an address; null where no host says, and then every address counts as run
 * @property {{ holderAt: (address: number, top: number) => number,
 *     holds: (facts: number, address: number) => boolean } | null} running  the running
 *     regions' code; null where code may be translated more than once
 * @property {(region: Region, unrun: number[]) => void} [note]  told of the region before any
 *     stop of its own
 */

/**
 * @param {Surroundings} around @param {number} entryTop
 * @param {number | undefined} seam  a stop it is known to need
 * @returns {{ region: Region, unrun: number[], held: number[] }}  the stops it was given: of
 *     code that never ran, of code others hold
 */
export function formFirst({ form, seen, running, note }, entryTop, seam){
    const whole = form(seam === undefined ? {} : { stops: [seam] }, true);
    const { bases } = whole;
    // A stop can break a loop or leave room under the caps for another path.
    // Judge copies on the blocks forming actually takes.
    const unrun = seen === null ? [] : unrunStops(whole, seen);
    note?.(whole, unrun);
    /** @param {Region} from @param {number[]} stops */
    const stopped = (from, stops)=>{
        if (stops.length === 0)
        {
            return from;
        }
        const region = form({ stops: [...stops, ...from.stops ?? []], bases }, false);
        releaseBlocks(from);
        return region;
    };
    const reachable = stopped(whole, unrun);
    const held = running === null ? []
        : stopsOf(reachable, entryTop, running.holderAt, running.holds);
    return { region: stopped(reachable, held), unrun, held };
}
