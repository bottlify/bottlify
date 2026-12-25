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
 * same, one of them in a module gathered from stored ones. `twin`: the same, made by each.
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
            : same.length > 0 ? ([row, ...same].some(one=>one.cutFrom !== null) ? 'cut' : 'twin')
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

/**
 * By executor, its regions cut out of stored modules (`all`), and those of them whose module
 * another executor runs whole as the rows were read (`live`), or it itself (`twice`): code held
 * twice. `modules` and `whole`: the modules another runs that they were cut out of, and the wasm
 * of that one's regions there - what it could have shared by taking them whole, functions no
 * region runs left out.
 *
 * @param {Map<number, Row[]>} rows  each executor's, by its index
 */
export function cutsOf(rows){
    /** By executor and stored module, the wasm of the regions that run in it, whole. */
    const whole = new Map([...rows].map(([index, own])=>{
        /** @type {Map<string, number>} */
        const by = new Map();
        for (const { module, wasm } of own)
        {
            if (module !== null)
            {
                by.set(module, (by.get(module) ?? 0) + wasm);
            }
        }
        return [index, by];
    }));
    /** @param {Row[]} some */
    const sum = some=>({ regions: some.length, wasm: some.reduce((all, { wasm })=>all + wasm, 0) });
    return [...rows].map(([index, own])=>{
        const others = [...whole].filter(([other])=>other !== index).map(([, by])=>by);
        const from = (/** @type {Row} */ { cutFrom })=>/** @type {string} */ (cutFrom);
        const cuts = own.filter(({ cutFrom })=>cutFrom !== null);
        const live = cuts.filter(row=>others.some(by=>by.has(from(row))));
        const modules = [...new Set(live.map(from))];
        return { index, own: sum(own), all: sum(cuts), live: sum(live),
            twice: sum(cuts.filter(row=>whole.get(index)?.has(from(row)))), modules: modules.length,
            whole: modules.reduce((all, key)=>
                all + Math.max(...others.map(by=>by.get(key) ?? 0)), 0) };
    });
}
