/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two runs of one program held against each other, from their `madeLog: "rows"`: how many of the
 * second's regions the first had made, and how much of what the second interpreted would have been
 * translated by then, had it made the first's regions ahead. What a list of an earlier run's
 * regions is worth, before there is one.
 */

/** @typedef {import('../../modules/cork/src/runtime/made-log.js').MadeRow} MadeRow */
/** @typedef {{ rows: MadeRow[], interpreted: [number, [number, number][]][] }} Made  one
 *     executor's: `interpreted` by stretches of the wall clock, by where it began, instructions */

/** Addresses are looked up by so many bytes. */
const GRANULE = 16;

/** The regions of a run in the order they were first made, one an address and top.
 * @param {Made[]} run */
export function regionsOf(run){
    /** @type {Map<string, MadeRow>} */
    const first = new Map();
    for (const row of run.flatMap(({ rows })=>rows).sort((a, b)=>a.at - b.at))
    {
        const key = `${row.entry}:${row.top}`;
        first.has(key) || first.set(key, row);
    }
    return [...first.values()];
}

/** The rows that hold an address, in the order they were given.
 * @param {MadeRow[]} rows */
function holders(rows){
    /** @type {Map<number, number[]>} */
    const by = new Map();
    rows.forEach((row, k)=>row.spans.forEach(([from, to])=>{
        for (let at = Math.floor(from / GRANULE); at * GRANULE < to; at++)
        {
            const here = by.get(at) ?? [];
            by.set(at, here);
            here.at(-1) !== k && here.push(k);
        }
    }));
    return (/** @type {number} */ address)=>(by.get(Math.floor(address / GRANULE)) ?? [])
        .find(k=>rows[k].spans.some(([from, to])=>address >= from && address < to)) ?? -1;
}

/** @param {MadeRow[]} rows */
const bytesOf = rows=>rows.reduce((sum, { spans })=>
    sum + spans.reduce((all, [from, to])=>all + to - from, 0), 0);

/** Of the second run's regions, how many and how many guest bytes the first had: at the address,
 * of the same bytes, and made alike.
 * @param {MadeRow[]} before @param {MadeRow[]} now */
export function alike(before, now){
    const had = new Map(before.map(row=>[`${row.entry}`, row]));
    const exact = new Map(before.map(row=>[`${row.entry}:${row.top}`, row]));
    const same = now.filter(row=>before.length > 0 && had.get(`${row.entry}`)?.hash === row.hash
        || exact.get(`${row.entry}:${row.top}`)?.hash === row.hash);
    const made = same.filter(row=>exact.get(`${row.entry}:${row.top}`)?.form === row.form);
    return [now, now.filter(row=>had.has(`${row.entry}`)), same, made]
        .map(rows=>({ regions: rows.length, bytes: bytesOf(rows) }));
}

/**
 * What the second run interpreted, by stretches of its clock: all of it; of that, from code it had
 * no region for yet; and of that, what the first's regions would have covered: all of them, and
 * only so many past the last one the second run had come to by then (`ahead`).
 * @param {Made[]} before @param {Made[]} now @param {number[]} ahead
 */
export function spared(before, now, ahead){
    const recipe = regionsOf(before);
    const regions = regionsOf(now);
    const [listed, made] = [holders(recipe), holders(regions)];
    const place = new Map(recipe.map(({ entry }, k)=>[entry, k]));
    /** @type {Map<number, Map<number, number>>} */
    const stretches = new Map();
    for (const [at, from] of now.flatMap(({ interpreted })=>interpreted))
    {
        const sums = stretches.get(at) ?? new Map();
        stretches.set(at, sums);
        from.forEach(([address, count])=>sums.set(address, (sums.get(address) ?? 0) + count));
    }
    let next = 0, reached = -1;
    return [...stretches].sort(([a], [b])=>a - b).map(([at, from])=>{
        for (; next < regions.length && regions[next].at < at; next++)
        {
            reached = Math.max(reached, place.get(regions[next].entry) ?? -1);
        }
        const sum = { at, all: 0, unmade: 0, listed: 0, ahead: ahead.map(()=>0) };
        for (const [address, count] of from)
        {
            sum.all += count;
            const mine = made(address);
            if (mine >= 0 && regions[mine].at <= at)
            {
                continue;
            }
            sum.unmade += count;
            const k = listed(address);
            sum.listed += k >= 0 ? count : 0;
            ahead.forEach((most, i)=>{
                sum.ahead[i] += k >= 0 && k <= reached + most ? count : 0;
            });
        }
        return sum;
    });
}
