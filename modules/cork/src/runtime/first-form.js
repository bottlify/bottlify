/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * first-form - a region formed for the first time: stopped where its code never ran, which
 * the walk itself asks (`ran` of `formRegion`), and where other regions hold its code
 * (`translated-once.js`). And one formed again for the callees its indirect calls were seen to
 * go to (`formAgain`). The engine's thread and a translator both form here, each with its own
 * way to the bytes and to what the running regions hold.
 */

import { releaseBlocks } from '../region.js';
import { stopsOf } from './translated-once.js';

/** @typedef {import('../region.js').Region} Region */
/**
 * `form`: the region formed as told, `first` before its bases are known; `seen`: whether the
 * interpreters have jumped to an address, null where all counts as run; `running`: the running
 * regions' code, null where code may be translated more than once; `known`: what a map knows of
 * it; `note`: told of the region before it is stopped at code others hold, and of its stops.
 * @typedef {{ seen: ((address: number) => boolean) | null, running: Running | null,
 *     known?: Known, form: (told: { stops?: number[], bases?: [number, number][],
 *         ran?: (address: number) => boolean }, first: boolean) => Region,
 *     note?: (region: Region, unrun: number[]) => void }} Surroundings
 */
/** @typedef {import('./by-function.js').Known | null} Known */
/** @typedef {{ holderAt: (address: number, top: number) => number,
 *     holds: (facts: number, address: number) => boolean, switchOnce?: boolean }} Running
 *     `switchOnce`: the setting */

/**
 * @param {Surroundings} around @param {number} entryTop
 * @param {number | undefined} seam  a stop it is known to need
 * @returns {{ region: Region, unrun: number[], held: number[] }}  the stops it was given: of
 *     code that never ran, of code others hold
 */
export function formFirst({ form, seen, running, known = null, note }, entryTop, seam){
    TOLD.stops = seam === undefined ? undefined : [seam];
    TOLD.ran = seen ?? undefined;
    TOLD.bases = undefined;
    const asked = form(TOLD, true);
    const { bases, stops } = asked;
    TOLD.ran = undefined;
    TOLD.bases = bases;
    // Not what its record would form again: formed as that says.
    asked.moved === true && releaseBlocks(asked);
    TOLD.stops = stops;
    const reachable = asked.moved === true ? form(TOLD, false) : asked;
    const unrun = seen === null || stops === undefined ? NONE
        : seam === undefined ? stops : stops.filter(address=>address !== seam);
    note?.(reachable, unrun);
    const held = running === null ? NONE
        : stopsOf(reachable, entryTop, running.holderAt, running.holds, running.switchOnce,
            known);
    if (held.length === 0)
    {
        return answer(reachable, unrun, held);
    }
    // A stop can break a loop or leave room under the caps for another path: judged on the
    // blocks forming took, and the region formed again without them.
    releaseBlocks(reachable);
    TOLD.stops = [...held, ...stops ?? []];
    TOLD.bases = bases;
    return answer(form(TOLD, false), unrun, held);
}

/** What `formFirst` tells the forming it is given, which takes it at once.
 * @type {{ stops?: number[], bases?: [number, number][], ran?: (address: number) => boolean }} */
const TOLD = { stops: undefined, bases: undefined, ran: undefined };
/** @type {number[]} */
const NONE = [];
/** What it answers, good until the next is asked.
 * @type {{ region: Region, unrun: number[], held: number[] }} */
const FIRST = { region: /** @type {any} */ (null), unrun: NONE, held: NONE };

/** @param {Region} region @param {number[]} unrun @param {number[]} held */
function answer(region, unrun, held){
    FIRST.region = region;
    FIRST.unrun = unrun;
    FIRST.held = held;
    TOLD.stops = TOLD.bases = undefined;
    return FIRST;
}

/**
 * What a running region is formed again for: `targets` every callee its calls are to have, by
 * the call's address, `added` those new to it, `worth` whether something is gained though none
 * of those comes in - a call sampled no more, copies of its loops' blocks; `stops` and `bases`
 * as it was formed with.
 * @typedef {{ targets?: [number, number[]][], added: [number, number[]][], worth: boolean,
 *     stops?: number[], bases?: [number, number][] }} Again
 */
/**
 * The region formed so, or none where no callee new to it could be formed in - a small leaf
 * is - and nothing else is gained; and by call the callees that could not, with why.
 *
 * @param {(told: { targets?: [number, number[]][], stops?: number[],
 *     bases?: [number, number][] }) => Region} form @param {Again} again
 * @returns {{ region: Region | null, missed: [number, number[], string][] }}
 */
export function formAgain(form, { targets, added, worth, stops, bases }){
    const region = form({ targets, stops, bases });
    const { blocks } = region;
    const starts = new Set(blocks.map(block=>block.start));
    /** @type {[number, number[], string][]} */
    const missed = [];
    let taken = worth;
    for (const [site, callees] of added)
    {
        const at = blocks.find(block=>site >= block.start && site < block.end);
        // A callee's far branch the region left as cold (`coldBranch`), taken often: followed,
        // its callee was formed in with it, or is too large for that now and stays a wasm
        // call, the branch no longer in the region - which no longer leaves there either way.
        // A call is in its region however its callees went.
        if (at === undefined)
        {
            taken = true;
            continue;
        }
        const out = callees.filter(target=>!starts.has(target));
        taken ||= out.length < callees.length;
        if (out.length > 0)
        {
            missed.push([site, out, at.exit.apart ?? 'full']);
        }
    }
    if (!taken)
    {
        releaseBlocks(region);
    }
    return { region: taken ? region : null, missed };
}
