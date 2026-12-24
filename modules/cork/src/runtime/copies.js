/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Why the live regions hold guest code more than once (`copyCauses`, a run under
 * observation): each block held by several is the one's it belongs to most, and a copy in
 * every other, counted by what brought it there. The regions are formed again as they were,
 * since a running one keeps no blocks.
 */

import { INSIDE, Walk } from './translated-once.js';
import { closeTables, openTables } from '../emit/workspace.js';

/** @typedef {import('../region.js').Region} Region */

/**
 * What a copy came by. `again`: another region of the same entry, at another x87 top or made
 * in another way. `callee`: a function formed into the region that calls it. The region that
 * starts inside another and goes on over the same code, by what its start is there: `after`
 * a call that left it, a `loop`'s head, or any other `middle`. `joined`: two regions with
 * starts of their own whose paths meet.
 */
const CAUSES = ['again', 'callee', 'after', 'loop', 'middle', 'joined'];

/** Which of a block's holders it belongs to: the one it starts, then one it lies on the path
 * of, one made inside another or a second time, and a caller it was formed into last. */
const OWN = 0, PATH = 1, WITHIN = 2, CALLED = 3;

/**
 * @param {Iterable<Region>} regions  the live ones
 * @param {Map<number, number>} [ran]  how often each block ran, by its start, where a profile says
 * @param {{ top: number, form: string }[]} [made]  by region, the x87 top it was compiled for
 *     and how it was compiled
 * @returns {{ bytes: number, distinct: number,
 *     again: Record<string, { regions: number, bytes: number }>,
 *     copies: Record<string, { bytes: number,
 *     blocks: number, crossed: number }>, within: Record<string, number> }}  `within`: the
 *     regions that start inside another, by the same causes; `crossed`: how often the program
 *     would have come to such a copy's code by a way between regions, had it only the one
 */
export function copiesOf(regions, ran = new Map(), made = []){
    /** By block start: its length, and its holders with how each holds it.
     * @type {Map<number, { bytes: number, holders: { at: number, called: boolean }[] }>} */
    const held = new Map();
    /** The ways on from each block, by its start, and whether it calls: there and back.
     * @type {Map<number, { to: Set<number>, calls: boolean }>} */
    const ways = new Map();
    /** By an address some region goes on at after a call or jumps back to. @type {Set<number>} */
    const after = new Set();
    /** @type {Set<number>} */
    const heads = new Set();
    /** @type {number[]} */
    const entries = [];
    for (const { entry, blocks } of regions)
    {
        const at = entries.push(entry) - 1;
        openTables();
        try
        {
            const { flags } = new Walk(blocks);
            blocks.forEach(({ start, end, exit }, k)=>{
                const one = held.get(start) ?? { bytes: end - start, holders: [] };
                held.set(start, one);
                one.holders.push({ at, called: (flags[k] & INSIDE) !== 0 });
                const calls = exit.kind === 'call' || exit.kind === 'indirect';
                const on = ways.get(start) ?? { to: new Set(), calls };
                ways.set(start, on);
                [...exit.targets, calls ? undefined : exit.next].forEach(to=>
                    to !== undefined && on.to.add(to));
                if (exit.kind === 'call' || exit.kind === 'indirect' || exit.kind === 'trap')
                {
                    after.add(exit.next);
                }
                exit.targets.filter(to=>exit.kind !== 'call' && to <= start)
                    .forEach(to=>heads.add(to));
            });
        }
        finally
        {
            closeTables();
        }
    }
    const first = new Map(entries.map((entry, at)=>/** @type {[number, number]} */ ([entry, at])).reverse());
    /** Why a region starts where another goes over, or none. */
    const starts = entries.map((entry, at)=>{
        if (first.get(entry) !== at)
        {
            return 'again';
        }
        const others = /** @type {{ holders: { at: number, called: boolean }[] }} */ (
            held.get(entry))?.holders.filter(one=>one.at !== at && entries[one.at] !== entry
                && !one.called) ?? [];
        return others.length === 0 ? null : after.has(entry) ? 'after' : heads.has(entry) ? 'loop'
            : 'middle';
    });
    const copies = Object.fromEntries(CAUSES.map(cause=>[cause,
        { bytes: 0, blocks: 0, crossed: 0 }]));
    /** @type {Record<string, number>} */
    const within = { after: 0, loop: 0, middle: 0 };
    starts.forEach(why=>{
        if (why !== null && why in within)
        {
            within[why]++;
        }
    });
    /** What the second regions of an entry have other than the first: the x87 `top`, the `form`,
     * `both`, or nothing told (`same`).
     * @type {Record<string, { regions: number, bytes: number }>} */
    const again = {};
    /** @param {number} at */
    const unlike = at=>{
        const [own, other] = [made[at], made[/** @type {number} */ (first.get(entries[at]))]];
        const top = own?.top !== other?.top;
        return own?.form !== other?.form ? top ? 'both' : 'form' : top ? 'top' : 'same';
    };
    starts.forEach((why, at)=>{
        if (why === 'again')
        {
            (again[unlike(at)] ??= { regions: 0, bytes: 0 }).regions++;
        }
    });
    let bytes = 0;
    let distinct = 0;
    /** By block: the region it would live in, and by each other that holds it, why.
     * @type {Map<number, { home: number, by: Map<number, string> }>} */
    const homes = new Map();
    for (const [start, { bytes: length, holders }] of held)
    {
        distinct += length;
        bytes += length * holders.length;
        const ranked = holders.map(({ at, called })=>({ at, rank: called ? CALLED
            : starts[at] !== null ? WITHIN : entries[at] === start ? OWN : PATH }))
            .sort((a, b)=>a.rank - b.rank);
        const home = { home: ranked[0].at, by: new Map() };
        homes.set(start, home);
        for (const { at, rank } of ranked.slice(1))
        {
            const why = rank === CALLED ? 'callee' : starts[at] ?? 'joined';
            home.by.set(at, why);
            copies[why].bytes += length;
            if (why === 'again')
            {
                again[unlike(at)].bytes += length;
            }
            copies[why].blocks++;
        }
    }
    for (const [start, { to: on, calls }] of ways)
    {
        // How a block's runs parted between its ways on the profile does not say: by how often
        // each of them ran.
        const from = /** @type {{ home: number }} */ (homes.get(start)).home;
        const taken = [...on].map(to=>/** @type {[number, number]} */ (
            [to, Math.min(ran.get(start) ?? 0, ran.get(to) ?? 0)]));
        const all = taken.reduce((sum, [, count])=>sum + count, 0);
        for (const [to, count] of taken)
        {
            const why = homes.get(to)?.by.get(from);
            if (why !== undefined && all > 0)
            {
                copies[why].crossed += (calls ? 2 : 1) * (ran.get(start) ?? 0) * count / all;
            }
        }
    }
    return { bytes, distinct, again, copies, within };
}
