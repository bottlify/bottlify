/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** How many of the largest areas are named one by one. */
const AREAS = 20;

/** Whose a block is, as a report says it: a heap by its handle. @param {any} owner */
const ownerName = owner=>(owner === null || owner === undefined ? 'the engine'
    : typeof owner === 'symbol' ? owner.description ?? 'unnamed'
        : typeof owner === 'number' ? 'heaps' : String(owner.name ?? owner.kind ?? owner));

/** @typedef {{ what: string, at: number, bytes: number, held: number }} Area */

/** What holds the most first. @param {Area} a @param {Area} b */
const byHeld = (a, b)=>b.held - a.held;

/** The largest areas alone, in place. @param {Area[]} areas */
const keepLargest = areas=>{
    areas.sort(byHeld);
    areas.length = Math.min(areas.length, AREAS);
};

/**
 * What the slabs of the small blocks hold, by bytes (`guest-heap.js`): the program's cells, those
 * in the caches, those free, and how many slabs give out less than a quarter.
 *
 * @typedef {{ slabs: number, bytes: number, live: number, cached: number, free: number,
 *     sparse: number }} Cells
 */

/**
 * @typedef {{ regions: { name: string, base: number, size: number, kind: string }[],
 *     blockAbove: (address: number) => { address: number, capacity: number, size: number,
 *         owner: any } | null,
 *     inMemory: (from: number, to: number) => number, reserve: number, cells: Cells | null
 * }} Given  the regions apart from each other
 */

/**
 * What of the program's space lies in memory, by whose it is. `slack` is what lies beside every
 * block: `reserve`, the frames a heap keeps for its next blocks, and the rest of others' frames.
 * `asked` is what the heaps' own blocks were asked for. cold: for a report
 *
 * @param {Given} given
 * @returns {{ bytes: number, slack: number, reserve: number, asked: number, cells: Cells | null,
 *     kinds: Record<string, number>, areas: Area[] }}
 */
export function guestHeld({ regions, blockAbove, inMemory, reserve, cells }){
    /** @type {Record<string, number>} */
    const kinds = {};
    /** @type {Area[]} */
    const areas = [];
    let bytes = 0;
    let slack = 0;
    let asked = 0;
    /** @param {string} kind @param {string} what @param {number} from @param {number} to */
    const add = (kind, what, from, to)=>{
        const held = inMemory(from, to);
        if (held === 0)
        {
            return 0;
        }
        kinds[kind] = (kinds[kind] ?? 0) + held;
        areas.push({ what, at: from, bytes: to - from, held });
        if (areas.length > 50 * AREAS)
        {
            keepLargest(areas);
        }
        return held;
    };
    for (const { name, base, size, kind } of regions)
    {
        const end = base + size;
        // An alias or a guard: no page of its own.
        if (kind === 'reserved')
        {
            continue;
        }
        if (kind !== 'arena')
        {
            bytes += add(kind, name, base, end);
            continue;
        }
        const whole = inMemory(base, end);
        let named = 0;
        // From the block the region may begin inside of.
        for (let block = blockAbove(-1); block !== null && block.address < end;
            block = blockAbove(block.address))
        {
            const from = Math.max(block.address, base);
            const to = Math.min(block.address + block.capacity, end);
            asked += to > from && typeof block.owner === 'number' ? block.size : 0;
            named += to > from
                ? add(ownerName(block.owner), ownerName(block.owner), from, to) : 0;
        }
        bytes += whole;
        slack += whole - named;
    }
    keepLargest(areas);
    // cold: a report asks for it
    return { bytes, slack, reserve, asked, cells, kinds, areas };
}
