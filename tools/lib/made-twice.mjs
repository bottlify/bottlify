/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Of what the executors of one process translated, what one of them had made already, and why it
 * was not taken: from each executor's `madeLog`. Bytes are the guest's, of the region made again.
 */

/** @typedef {import('../../modules/cork/src/runtime/made-log.js').MadeRow} MadeRow */

/**
 * Why a region an executor made was not another's. `there`: the same bytes compiled the same way,
 * published before the store was asked. `atOnce`: the same, published after. `unasked`: the same,
 * and the store was never asked. `otherForm`: the same bytes compiled otherwise. `otherTop`: made
 * for another x87 top. `otherCut`: other bytes from the same address. `inside`: most of its bytes
 * in regions the other made from other addresses. `alone`: none of these.
 * @typedef {'there' | 'atOnce' | 'unasked' | 'otherForm' | 'otherTop' | 'otherCut' | 'inside'
 *     | 'alone'} Reason
 */

/** @param {MadeRow} row */
const bytesOf = row=>row.spans.reduce((sum, [from, to])=>sum + to - from, 0);

/** The bytes of a region's spans another executor's regions hold, `held` by 16.
 * @param {MadeRow} row @param {Set<number>} held */
function heldOf(row, held){
    let bytes = 0;
    for (const [from, to] of row.spans)
    {
        for (let at = from; at < to; at++)
        {
            bytes += held.has(Math.floor(at / 16)) ? 1 : 0;
        }
    }
    return bytes;
}

/** @param {MadeRow} row @param {MadeRow[]} others  made before it, at its address
 * @param {Set<number>} held @returns {Reason} */
function reasonOf(row, others, held){
    const tops = others.filter(one=>one.top === row.top);
    const same = tops.filter(one=>one.hash === row.hash);
    const alike = same.filter(one=>one.form === row.form);
    if (alike.length > 0)
    {
        return row.missedAt === 0 ? 'unasked'
            : alike.some(one=>one.at < row.missedAt) ? 'there' : 'atOnce';
    }
    return same.length > 0 ? 'otherForm' : tops.length > 0 ? 'otherCut'
        : others.length > 0 ? 'otherTop'
            : heldOf(row, held) * 2 > bytesOf(row) ? 'inside' : 'alone';
}

/**
 * Every region made, in the order of time, by why it was made (`Why`) and by its reason against
 * what other executors had made before it.
 * @param {MadeRow[][]} executors
 */
export function madeTwice(executors){
    const all = executors.flatMap((rows, by)=>rows.map(row=>({ row, by })))
        .sort((a, b)=>a.row.at - b.row.at);
    const at = executors.map(()=>/** @type {Map<number, MadeRow[]>} */ (new Map()));
    const held = executors.map(()=>/** @type {Set<number>} */ (new Set()));
    /** @type {Record<string, Record<string, { regions: number, bytes: number }>>} */
    const reasons = {};
    for (const { row, by } of all)
    {
        const others = at.flatMap((map, one)=>(one === by ? [] : map.get(row.entry) ?? []));
        const around = new Set();
        held.forEach((granules, one)=>one !== by && row.spans.forEach(([from, to])=>{
            for (let granule = Math.floor(from / 16); granule * 16 < to; granule++)
            {
                granules.has(granule) && around.add(granule);
            }
        }));
        const one = (reasons[reasonOf(row, others, around)] ??= {})[row.why] ??=
            { regions: 0, bytes: 0 };
        one.regions++;
        one.bytes += bytesOf(row);
        at[by].set(row.entry, [...at[by].get(row.entry) ?? [], row]);
        for (const [from, to] of row.spans)
        {
            for (let granule = Math.floor(from / 16); granule * 16 < to; granule++)
            {
                held[by].add(granule);
            }
        }
    }
    return reasons;
}

/** What each reason is called in a report. @type {Record<Reason, string>} */
const TOLD = {
    there: 'the same, in the store before it was asked',
    atOnce: 'the same, made at once',
    unasked: 'the same, the store not asked',
    otherForm: 'the same bytes compiled otherwise',
    otherTop: 'at another x87 top',
    otherCut: 'other bytes from its address',
    inside: 'most of it in regions from other addresses',
    alone: 'no other executor\'s',
};

/**
 * @param {{ madeLog?: { rows?: MadeRow[] } }[]} corks  each executor's diagnostics
 * @returns {string[]}
 */
export function describeMadeTwice(corks){
    if (corks.length < 2 || corks.some(cork=>cork.madeLog?.rows === undefined))
    {
        return ['made by several executors: not measured (--cork-config \'{"madeLog":"rows"}\','
            + ' two executors or more)'];
    }
    const reasons = madeTwice(corks.map(cork=>/** @type {any} */ (cork.madeLog).rows));
    const sum = (/** @type {{ bytes: number }[]} */ each)=>
        each.reduce((bytes, one)=>bytes + one.bytes, 0);
    const all = Object.values(reasons).flatMap(by=>Object.values(by));
    return [`made by ${corks.length} executors: ${all.reduce((n, one)=>n + one.regions, 0)}`
        + ` regions, ${(sum(all) / 1024).toFixed(0)}`
        + ' KB of code; against what another had made before:',
    ...Object.entries(reasons).sort(([, a], [, b])=>sum(Object.values(b)) - sum(Object.values(a)))
        .map(([reason, by])=>`  ${(100 * sum(Object.values(by)) / Math.max(1, sum(all))).toFixed(0)
            .padStart(3)} %  ${TOLD[/** @type {Reason} */ (reason)]}: ${Object.entries(by)
            .sort(([, a], [, b])=>b.bytes - a.bytes).map(([why, { regions }])=>`${why} ${regions}`)
            .join(', ')}`)];
}
