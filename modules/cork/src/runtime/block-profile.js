/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The block profile's readers (`blockProfile`): the table past cork's own
 * tables where every translated block counts its executions. A module of its
 * own, reached only behind the build's diagnostics guard, so a production
 * bundle carries none of it.
 */

import { BlockSlot, MECHANISM_NAMES, Tables, TransferSlot, blockProfileAt, mechanismAt,
    transferTargetAt }
    from './layout.js';

/**
 * @typedef {{ entry: number, spans: [number, number][] }} ProfiledRegion
 *     what a region record tells the profile: its entry and its blocks' spans
 */

/**
 * Every counted block as [address, executions, shared, region entry], by the
 * slot table: the entry of a region the block is in (-1 when none is), so a
 * profile of the regions' functions divides by the instructions they ran.
 *
 * @param {DataView} data  over the memory the tables are in
 * @param {{ tables: number, hashShift?: number }} layout
 * @param {Iterable<ProfiledRegion>} regions
 * @returns {[number, number, number, number][]}
 */
export function blockCounts(data, layout, regions){
    const base = layout.tables + blockProfileAt(layout);
    /** @type {Map<number, number>} */
    const regionOf = new Map();
    for (const record of regions)
    {
        for (const [start] of record.spans)
        {
            if (!regionOf.has(start))
            {
                regionOf.set(start, record.entry);
            }
        }
    }
    /** @type {[number, number, number, number][]} */
    const out = [];
    for (let slot = 0; slot < Tables.BLOCK_SLOTS; slot++)
    {
        const at = base + slot * Tables.BLOCK_SLOT;
        const count = data.getUint32(at + BlockSlot.COUNT, true);
        if (count > 0)
        {
            const address = data.getUint32(at + BlockSlot.START, true);
            out.push([address, count, data.getUint32(at + BlockSlot.SHARED, true),
                regionOf.get(address) ?? -1]);
        }
    }
    return out.sort((one, two)=>two[1] - one[1]);
}

/** @param {DataView} data @param {{ tables: number, hashShift?: number }} layout */
export function resetBlockCounts(data, layout){
    const base = layout.tables + blockProfileAt(layout);
    for (let slot = 0; slot < Tables.BLOCK_SLOTS; slot++)
    {
        data.setUint32(base + slot * Tables.BLOCK_SLOT + BlockSlot.COUNT, 0, true);
    }
    for (let mechanism = 0; mechanism < Tables.MECHANISMS; mechanism++)
    {
        data.setBigUint64(layout.tables + mechanismAt(layout, mechanism), 0n, true);
    }
    for (let slot = 0; slot < Tables.BLOCK_SLOTS; slot++)
    {
        data.setUint32(layout.tables + transferTargetAt(layout, slot) + TransferSlot.COUNT, 0,
            true);
    }
}

/**
 * The run's count of each `Mechanism`, by name.
 *
 * @param {DataView} data  over the memory the tables are in
 * @param {{ tables: number, hashShift?: number }} layout
 * @returns {Record<string, number>}
 */
export function mechanismCounts(data, layout){
    /** @type {Record<string, number>} */
    const out = {};
    MECHANISM_NAMES.forEach((name, mechanism)=>{
        out[name] = Number(data.getBigUint64(layout.tables + mechanismAt(layout, mechanism), true));
    });
    return out;
}

/**
 * The forty most executed, with the region each is in.
 *
 * @param {[number, number, number, number][]} blocks
 * @param {Iterable<ProfiledRegion>} regions
 */
export function topBlocks(blocks, regions){
    return blocks.slice(0, 40).map(([address, count, shared])=>{
        let entry = -1;
        let size = 0;
        for (const record of regions)
        {
            const span = record.spans.find(([start])=>start === address);
            if (span)
            {
                entry = record.entry;
                size = span[1] - span[0];
                break;
            }
        }
        return { address, count, shared: shared !== 0, entry, bytes: size };
    });
}

/**
 * Where the shared transfer went by its hash probe, the most often first, as
 * [address, times]: the jumps between regions no direct link took. A slot two
 * targets shared holds the last one's address and both's count.
 *
 * @param {DataView} data  over the memory the tables are in
 * @param {{ tables: number, hashShift?: number }} layout
 * @param {number} [top]
 * @returns {[number, number][]}
 */
export function transferTargets(data, layout, top = 200){
    /** @type {[number, number][]} */
    const out = [];
    for (let slot = 0; slot < Tables.BLOCK_SLOTS; slot++)
    {
        const at = layout.tables + transferTargetAt(layout, slot);
        const count = data.getUint32(at + TransferSlot.COUNT, true);
        if (count > 0)
        {
            out.push([data.getUint32(at + TransferSlot.TARGET, true), count]);
        }
    }
    return out.sort((one, two)=>two[1] - one[1]).slice(0, top);
}

/**
 * How forming reached a block, the way a block reached two ways counts as the first: the
 * entry, a jump's target, a conditional branch's taken target, a switch's case, the return
 * after a call, a callee formed in, a conditional branch's fall-through, code a block ran
 * into. The interpreters count a start only when control jumps to it (`countHot`), so
 * the last two are never seen by the hot counts, run or not.
 */
export const REACHES = ['entry', 'jump', 'taken', 'case', 'return', 'callee', 'notTaken',
    'ranInto'];

/**
 * By block start, how forming reached it (an index into `REACHES`).
 *
 * @param {import('../region.js').Region} region
 * @returns {Map<number, number>}
 */
export function reachesOf(region){
    const held = new Set(region.entries);
    const reach = new Map([[region.entry, 0]]);
    /** @param {number} at @param {number} kind */
    const note = (at, kind)=>{
        if (held.has(at) && !((reach.get(at) ?? Infinity) <= kind))
        {
            reach.set(at, kind);
        }
    };
    for (const { exit } of region.blocks)
    {
        if (exit.table !== undefined)
        {
            exit.targets.forEach(at=>note(at, 3));
            continue;
        }
        switch (exit.kind)
        {
            case 'jump': note(exit.targets[0], 1); break;
            case 'jcc': case 'loop':
                note(exit.targets[0], exit.targets[0] === exit.next ? 6 : 2);
                note(exit.next, 6);
                break;
            case 'fallthrough': note(exit.next, 7); break;
            case 'call': case 'indirect': case 'trap':
                note(exit.next, 4);
                if (exit.kind === 'call' || exit.predicted === true)
                {
                    exit.targets.forEach(at=>note(at, 5));
                }
                break;
            default: break;
        }
    }
    return reach;
}

/**
 * The blocks of the regions formed first, by how their region came (a hot entry, or a
 * callee batched with a region that calls it) and how forming reached them: blocks and
 * guest bytes, those whose start the hot counts had not seen when formed, and of those
 * the ones that ran by now - translated (`counts`, the block profile) or interpreted
 * (`seen` now).
 *
 * @param {Map<number, [number, boolean, number, boolean]>} formed  by block start: its
 *     reach, seen when formed, guest bytes, batched as a callee
 * @param {Map<number, number>} counts  executions by block start
 * @param {(address: number) => boolean} seen
 */
export function reachRows(formed, counts, seen){
    /** @type {Record<string, { blocks: number, bytes: number, unseen: number,
     *     unseenBytes: number, unseenRan: number, ran: number }>} */
    const rows = {};
    for (const [start, [reach, seenThen, bytes, callee]] of formed)
    {
        const name = `${callee ? 'callee' : 'hot'} ${REACHES[reach] ?? 'other'}`;
        const row = rows[name] ??= { blocks: 0, bytes: 0, unseen: 0, unseenBytes: 0,
            unseenRan: 0, ran: 0 };
        const ran = (counts.get(start) ?? 0) > 0 || seen(start);
        row.blocks++;
        row.bytes += bytes;
        row.ran += ran ? 1 : 0;
        if (!seenThen)
        {
            row.unseen++;
            row.unseenBytes += bytes;
            row.unseenRan += ran ? 1 : 0;
        }
    }
    return rows;
}

/**
 * What lies past each stop of code that had not run (`first-form.js`), as the region formed
 * without it shows: `loop`, a way from the stop comes back to it; `rejoins`, one leads into
 * code the region keeps; `ends`, neither.
 *
 * @param {import('../region.js').Region} region  formed before it was stopped
 * @param {number[]} stops
 * @returns {Map<number, 'loop' | 'rejoins' | 'ends'>}
 */
export function stopKinds({ blocks, entry }, stops){
    const byStart = new Map(blocks.map(block=>[block.start, block]));
    /** Every block a walk from `from` meets, itself only when it comes back to it.
     * @param {number} from @param {Set<number>} [barred] */
    const past = (from, barred)=>{
        /** @type {Set<number>} */
        const met = new Set();
        const work = [from];
        while (work.length > 0)
        {
            const { exit } = byStart.get(/** @type {number} */ (work.pop())) ?? {};
            for (const at of exit === undefined ? [] : [...exit.targets, exit.next])
            {
                if (byStart.has(at) && !met.has(at) && !barred?.has(at))
                {
                    met.add(at);
                    work.push(at);
                }
            }
        }
        return met;
    };
    const kept = past(entry, new Set(stops)).add(entry);
    return new Map(stops.map(stop=>{
        const met = past(stop);
        return [stop, met.has(stop) ? 'loop' : [...met].some(at=>kept.has(at)) ? 'rejoins'
            : 'ends'];
    }));
}

/**
 * A profiling run's stops of code that had not run, by address: how often it ran since, how
 * many regions stopped there, whether it lies in the span of a stopping region's own function
 * and what lies past it (`stopKinds`); the one that ran most first.
 *
 * @param {{ stops: Map<number, string>, own: Set<number> }[]} hulls  the regions that stopped
 * @param {Map<number, number>} counts  executions by block start
 * @returns {[number, number, number, boolean, string][]}
 */
export function stopRows(hulls, counts){
    /** @type {Map<number, [number, number, number, boolean, string]>} */
    const rows = new Map();
    for (const { stops, own } of hulls)
    {
        for (const [at, kind] of stops)
        {
            const row = rows.get(at) ?? [at, counts.get(at) ?? 0, 0, false, kind];
            row[2]++;
            row[3] ||= own.has(at);
            rows.set(at, row);
        }
    }
    return [...rows.values()].sort((a, b)=>b[1] - a[1] || a[0] - b[0]);
}
