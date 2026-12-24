/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What of one executor's translated code another holds too, and why the rest of it is written
 * otherwise: the live regions of two runtimes (`regionRows` in cork's diagnostics) laid side by
 * side. Each region of the `later` one is counted once, by the region of the `first` nearest it.
 */

/** @typedef {import('../../modules/cork/src/runtime/held-rows.js').HeldRow} Row */
/** @typedef {{ regions: number, guest: number, wasm: number, common: number }} Sum */

/**
 * `shared`: the same entry, code and form, both run in one stored module, whole. `cut`: the
 * same, one of them in a module cut out of a stored one. `twin`: the same, made by each.
 * `entry`: the same entry, other code or form, `why` says which. `inside`: it starts at a block
 * of a region that starts elsewhere. `around`: it holds the start of one. `meets`: they hold a
 * block in common otherwise. `alone`: the first holds none of its blocks.
 */
export const KINDS = Object.freeze(['shared', 'cut', 'twin', 'entry', 'inside', 'around', 'meets',
    'alone']);

/** @returns {Sum} */
const nothing = ()=>({ regions: 0, guest: 0, wasm: 0, common: 0 });

/** @param {Row} row @returns {[number, number][]} */
const blocksOf = ({ spans })=>Array.from({ length: spans.length / 2 },
    (_, i)=>[spans[2 * i], spans[2 * i + 1]]);

/** @param {unknown} one @param {unknown} other */
const alike = (one, other)=>JSON.stringify(one) === JSON.stringify(other);

/**
 * Why two regions of one entry are not one: `top` of the x87 stack, `form` they were compiled
 * for, `calls` formed in, `held` - a stop at code its own executor held in another region -
 * `ran`, a stop at code that had not run there, `bases` of a jump table, and `code`, where all
 * of these agree: the program's bytes were others, or a region was formed again since.
 *
 * @param {Row} later @param {Row} first
 * @param {[(address: number) => boolean, (address: number) => boolean]} holds  whether an
 *     executor's regions, the later's and the first's, hold a block there now
 */
export function causesOf(later, first, holds){
    const causes = [];
    if (later.top !== first.top)
    {
        causes.push('top');
    }
    if (later.form !== first.form)
    {
        causes.push('form');
    }
    if (!alike(later.targets, first.targets))
    {
        causes.push('calls');
    }
    const only = [[later, first], [first, later]].map(([one, other])=>
        one.stops.filter(address=>!other.stops.includes(address)));
    if (only.some((stops, i)=>stops.some(holds[i])))
    {
        causes.push('held');
    }
    if (only.some((stops, i)=>stops.some(address=>!holds[i](address))))
    {
        causes.push('ran');
    }
    if (!alike(later.bases, first.bases))
    {
        causes.push('bases');
    }
    return causes.length === 0 ? ['code'] : causes;
}

/**
 * @param {Row[]} first @param {Row[]} later
 * @returns {{ total: { first: Sum, later: Sum }, kinds: Record<string, Sum>,
 *     why: Record<string, Sum>, copied: number }}  `common`: the guest bytes of a kind's regions
 *     the first holds; `why`: the regions of the kind `entry`, by all their causes; `copied`:
 *     the later's wasm for guest code the first holds, by its share of each region's bytes
 */
export function compareRows(first, later){
    /** By a block's start, the first's regions that hold it. @type {Map<number, Row[]>} */
    const holders = new Map();
    /** @type {Map<number, Row[]>} */
    const entries = new Map();
    for (const row of first)
    {
        entries.set(row.entry, [...entries.get(row.entry) ?? [], row]);
        for (const [start] of blocksOf(row))
        {
            holders.set(start, [...holders.get(start) ?? [], row]);
        }
    }
    const own = new Set(later.flatMap(row=>blocksOf(row).map(([start])=>start)));
    /** @type {[(address: number) => boolean, (address: number) => boolean]} */
    const holds = [address=>own.has(address), address=>holders.has(address)];
    const kinds = Object.fromEntries(KINDS.map(kind=>[kind, nothing()]));
    /** @type {Record<string, Sum>} */
    const why = {};
    const total = { first: nothing(), later: nothing() };
    /** @param {Sum} sum @param {Row} row @param {number} guest @param {number} common */
    const add = (sum, row, guest, common)=>{
        sum.regions++;
        sum.guest += guest;
        sum.wasm += row.wasm;
        sum.common += common;
    };
    /** @param {[number, number][]} blocks */
    const sizeOf = blocks=>blocks.reduce((sum, [start, end])=>sum + end - start, 0);
    first.forEach(row=>add(total.first, row, sizeOf(blocksOf(row)), 0));
    let copied = 0;
    for (const row of later)
    {
        const blocks = blocksOf(row);
        const starts = new Set(blocks.map(([start])=>start));
        const guest = sizeOf(blocks);
        const common = sizeOf(blocks.filter(([start])=>holders.has(start)));
        const rivals = entries.get(row.entry) ?? [];
        const same = rivals.filter(one=>one.hash === row.hash && one.top === row.top
            && one.form === row.form);
        /** @param {Row} one */
        const shared = one=>sizeOf(blocksOf(one).filter(([start])=>starts.has(start)));
        const kind = same.some(one=>one.module !== null && one.module === row.module) ? 'shared'
            : same.length > 0 ? (row.cut || same.some(one=>one.cut) ? 'cut' : 'twin')
                : rivals.length > 0 ? 'entry'
                    : holders.has(row.entry) ? 'inside'
                        : common === 0 ? 'alone'
                            : blocks.some(([start])=>entries.has(start)) ? 'around' : 'meets';
        add(kinds[kind], row, guest, common);
        add(total.later, row, guest, common);
        copied += guest > 0 ? row.wasm * common / guest : 0;
        if (kind === 'entry')
        {
            const nearest = rivals.reduce((best, one)=>(shared(one) > shared(best) ? one : best));
            const causes = causesOf(row, nearest, holds).join(' + ');
            add(why[causes] ??= nothing(), row, guest, common);
        }
    }
    return { total, kinds, why, copied: Math.round(copied) };
}
