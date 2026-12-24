/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * first-form - a region formed for the first time: stopped where its code never ran, which
 * the walk itself asks (`ran` of `formRegion`), and where other regions hold its code
 * (`translated-once.js`). The engine's thread and a translator
 * both form here, each with its own way to the bytes and to what the running regions hold.
 */

import { releaseBlocks } from '../region.js';
import { stopsOf } from './translated-once.js';

/** @typedef {import('../region.js').Region} Region */
/**
 * `form`: the region formed as told, `first` before its bases are known; `seen`: whether the
 * interpreters have jumped to an address, null where no host says and all counts as run;
 * `running`: the running regions' code, null where code may be translated more than once;
 * `note`: told of the region before it is stopped at code others hold, and of its stops.
 * @typedef {{ seen: ((address: number) => boolean) | null, running: Running | null,
 *     form: (told: { stops?: number[], bases?: [number, number][],
 *         ran?: (address: number) => boolean }, first: boolean) => Region,
 *     note?: (region: Region, unrun: number[]) => void }} Surroundings
 */
/** @typedef {{ holderAt: (address: number, top: number) => number,
 *     holds: (facts: number, address: number) => boolean }} Running */

/**
 * @param {Surroundings} around @param {number} entryTop
 * @param {number | undefined} seam  a stop it is known to need
 * @returns {{ region: Region, unrun: number[], held: number[] }}  the stops it was given: of
 *     code that never ran, of code others hold
 */
export function formFirst({ form, seen, running, note }, entryTop, seam){
    const asked = form({ ...seam === undefined ? {} : { stops: [seam] },
        ...seen === null ? {} : { ran: seen } }, true);
    const { bases, stops } = asked;
    // Not what its record would form again: formed as that says.
    const reachable = asked.moved === true ? form({ stops, bases }, false) : asked;
    const unrun = seen === null || stops === undefined ? []
        : stops.filter(address=>address !== seam);
    note?.(reachable, unrun);
    const held = running === null ? []
        : stopsOf(reachable, entryTop, running.holderAt, running.holds);
    if (held.length === 0)
    {
        return { region: reachable, unrun, held };
    }
    // A stop can break a loop or leave room under the caps for another path: judged on the
    // blocks forming took, and the region formed again without them.
    const region = form({ stops: [...held, ...stops ?? []], bases }, false);
    releaseBlocks(reachable);
    return { region, unrun, held };
}
