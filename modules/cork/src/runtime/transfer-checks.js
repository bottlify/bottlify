/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { LABELS, PRIVATE, pairsOf } from './record-words.js';
import { NO_FACTS } from './region-facts.js';
import { hashOfWords } from './region-words.js';
import { SUMMARY_PARTS } from './summary-words.js';
import { ANY_TOP, TransferPath, nextSlot, slotOf } from './entries.js';
import { HASH_NEAR, Tables, hashSlotsOf } from './layout.js';
import { PageFlag } from './pages.js';

/** @typedef {import('./state.js').RegionRecord} RegionRecord */

const paths = Object.keys(TransferPath);

/** A fresh probe of the executor's own hash, independent of the address computed in wasm.
 * @param {DataView} v @param {number} base @param {number} count
 * @param {number} first @param {number} eip @param {number} top */
function probe(v, base, count, first, eip, top){
    if (eip === 0)
    {
        return -1;
    }
    for (let i = 1, slot = first; i <= count + HASH_NEAR; slot = nextSlot(slot, i++, count - 1))
    {
        const at = base + slot * Tables.HASH_SLOT;
        const key = v.getUint32(at, true);
        if (key === 0)
        {
            break;
        }
        const held = v.getUint8(at + 10);
        if (key === eip && (held === ANY_TOP || held === top))
        {
            return slot;
        }
    }
    return -1;
}

/** @param {DataView} view @param {number} at @param {number} index */
function readSlot(view, at, index){
    if (at < 0 || at + Tables.HASH_SLOT > view.byteLength)
    {
        return null;
    }
    return { index, address: view.getUint32(at, true), table: view.getUint32(at + 4, true),
        label: view.getUint16(at + 8, true), top: view.getUint8(at + 10),
        empty: view.getUint8(at + 11) };
}

/** Pairs that lie one after another, as a map. @param {ArrayLike<number>} pairs */
export function mapOf(pairs){
    /** @type {Map<number, number>} */
    const map = new Map();
    for (let i = 0; i < pairs.length; i += 2)
    {
        map.set(pairs[i], pairs[i + 1]);
    }
    return map;
}

/** A translation's private labels, none where it has no such list. @param {Uint32Array} built
 * @param {number} at */
const privateOf = (built, at)=>(built[at + PRIVATE] === 0 ? undefined
    : mapOf(pairsOf(built, at, PRIVATE)));

/** @param {object} state */
export function createTransferChecks(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { entries, layout, codePages, codeBase, read, view, codeShared } =
        /** @type {import('./state.js').Base} */ (state);
    const table = /** @type {WebAssembly.Table} */ (rt.table);
    const base = layout.tables + Tables.HASH;
    const count = hashSlotsOf(layout);
    const range = layout.address === 'i64' ? layout.place ?? 0 : 0;
    const executor = codeShared?.index ?? layout.processor ?? 0;
    const checked = Object.fromEntries(paths.map(path=>[path, 0]));
    /** @type {Record<string, any>[]} */
    const first = [];
    const counts = { checked, mismatches: 0, first };
    /** @type {WeakMap<RegionRecord, { stamp: number, summary: import('./summary.js').RegionSummary,
     *     labels: Map<number, number>, privateLabels?: Map<number, number> }>} */
    const published = new WeakMap();

    /** @param {RegionRecord} record */
    const pagesOf = record=>{
        if (record.facts === NO_FACTS)
        {
            return { written: null, changed: null, moved: null, gone: true };
        }
        const before = published.get(record);
        const changed = before
            ? hashOfWords(read, before.summary, 0, SUMMARY_PARTS) !== record.hash : null;
        const moved = before ? rt.stamp(rt.facts.pages(record.facts)) !== before.stamp : null;
        /** @type {[number, number, number][]} */
        const pieces = [];
        rt.facts.granules(record.facts, (...piece)=>pieces.push(piece));
        for (const [page, lo, hi] of pieces)
        {
            const flags = codePages.get(page);
            const [from, to] = codePages.codeRange(page);
            if (!(flags & PageFlag.HAS_CODE)
                || flags & (PageFlag.INACCESSIBLE | PageFlag.NO_EXECUTE)
                || from > lo || to < hi || !rt.byPage.get(page)?.has(record))
            {
                return { written: changed || moved, changed, moved, page, flags, from, to, lo, hi };
            }
        }
        return { written: changed || moved, changed, moved };
    };

    // A freed cell can still hold an export whose last live entry is gone.
    /** @type {WeakMap<Function, number>} */
    const starts = new WeakMap();
    /** @param {number} index @param {Function | null | undefined} fn */
    const cellOf = (index, fn)=>{
        if (fn === null || fn === undefined)
        {
            return fn === null ? null : 'outside table';
        }
        const named = rt.recordAt.get(index);
        return { region: starts.get(fn) ?? null, registered: named?.entry ?? null };
    };

    /** The transfer accepts the first matching top, even when both an exact
     * and an ANY_TOP translation exist. A prediction can also be private to the caller.
     * @param {WebAssembly.Instance} instance @param {number} kind @param {number} caller
     * @param {number} eip @param {number} top @param {number} address @param {bigint} word */
    const inspect = (instance, kind, caller, eip, top, address, word)=>{
        const path = paths[kind];
        checked[path]++;
        const v = view();
        const asked = top;
        if (top < 0)
        {
            top = v.getUint8(layout.x87Top);
        }
        // Neither looks at the hash: the label is one of the caller's own.
        const back = kind === TransferPath.back;
        const predicted = kind === TransferPath.predicted || back;
        const home = slotOf(eip, layout.hashShift);
        const found = probe(v, base, count, home, eip, top);
        const full = found < 0 ? null : readSlot(v, base + found * Tables.HASH_SLOT, found);
        const at = predicted ? base + (found < 0 ? home : found) * Tables.HASH_SLOT
            : range + address;
        const slot = readSlot(v, at, (at - base) / Tables.HASH_SLOT);
        const index = entries.entryOf(eip, full?.top ?? top);
        const entry = index < 0 ? undefined : entries.at(index);
        const owner = rt.recordOf.get(index);
        const chosen = predicted ? full?.table : Number(word & 0xffffffffn);
        const fn = chosen !== undefined && chosen < table.length ? table.get(chosen) : undefined;
        const label = predicted ? Number(word & 0xffffffffn) : Number(word >> 32n & 0xffffn);
        const reasons = [];
        if (full && (!entry || !owner || entry.slot !== found || entry.table !== full.table
            || entry.label !== full.label || entry.top !== full.top || entry.empty !== full.empty))
        {
            reasons.push('hash differs from live entry');
        }
        if (!full && (!predicted || (entry?.slot ?? -1) >= 0))
        {
            reasons.push('hash miss');
        }
        if (!predicted && (slot?.index !== found || slot?.address !== eip
            || chosen !== full?.table
            || label !== full?.label || Number(word >> 48n & 255n) !== full?.top
            || Number(word >> 56n & 255n) !== full?.empty))
        {
            reasons.push('selected slot differs from probe');
        }
        if ((!predicted || full) && (!entry || !owner || fn !== entry.fn
            || starts.get(fn) !== owner.entry || owner.table !== chosen
            || rt.recordAt.get(owner.table) !== owner
            || published.get(owner)?.labels.get(eip) !== entry.label))
        {
            reasons.push('wrong cell or label');
        }
        const { base: start, arms } = /** @type {any} */ (instance.exports);
        const arm = kind === TransferPath.tail && start && chosen !== undefined
            ? (chosen - start.value) >>> 0 : undefined;
        if (arm !== undefined && arm < arms.value && instance.exports[`r${arm}`] !== fn)
        {
            reasons.push('placed arm differs from cell');
        }
        let target = owner;
        if (predicted)
        {
            target = undefined;
            for (const record of rt.heldModules.get(instance)?.records ?? [])
            {
                if (record.entry !== caller || back && asked >= 0
                    && record.entryTop !== Number(word >> 32n))
                {
                    continue;
                }
                const known = published.get(record);
                if (known?.labels.get(address) === label
                    || known?.privateLabels?.get(label) === address)
                {
                    target = record;
                    break;
                }
            }
            if (address !== eip || !target)
            {
                reasons.push('wrong prediction');
            }
            if (back && asked >= 0 && Number(word >> 32n) !== asked)
            {
                reasons.push('another x87 top');
            }
        }
        const pages = target && pagesOf(target);
        const standalone = predicted && owner && owner !== target ? pagesOf(owner) : undefined;
        if (standalone && (standalone.changed !== false || standalone.page !== undefined))
        {
            reasons.push('standalone code or page changed');
        }
        if (pages && (pages.changed !== false || pages.page !== undefined))
        {
            reasons.push('target code or page changed');
        }
        if (reasons.length && ++counts.mismatches <= 8)
        {
            first.push({ path, reasons, executor, codeBase, caller, eip, top, slot,
                chosen, label, arm, prediction: predicted ? address : undefined,
                cell: cellOf(chosen ?? -1, fn), full, expected: entry ? { region: owner?.entry,
                    top: entry.top, table: entry.table, label: entry.label, empty: entry.empty,
                    slot: entry.slot } : null, pages: pages ?? null, standalone });
        }
    };
    return {
        /** @param {Function} fn @param {number} start */
        bind(fn, start){
            starts.set(fn, start);
        },
        /** @param {RegionRecord} record @param {import('./summary.js').RegionSummary} summary
         * @param {Uint32Array} built  the words of its translation @param {number} at */
        publish(record, summary, built, at){
            published.set(record, { stamp: rt.stamp(rt.facts.pages(record.facts)),
                summary, labels: mapOf(pairsOf(built, at, LABELS)),
                privateLabels: privateOf(built, at) });
        },
        /** A relink must keep public labels but can renumber private copies.
         * @param {RegionRecord} record @param {Uint32Array} built @param {number} at */
        relink(record, built, at){
            const known = published.get(record);
            if (known)
            {
                known.privateLabels = privateOf(built, at);
            }
        },
        /** @param {() => WebAssembly.Instance} instance */
        hook(instance){
            /** @param {number} kind @param {number} caller @param {number} eip
             * @param {number} top @param {number} address @param {bigint} word */
            return (kind, caller, eip, top, address, word)=>
                inspect(instance(), kind, caller >>> 0, eip >>> 0, top, address >>> 0, word);
        },
        counts,
        report: ()=>({ ...counts, checked: { ...checked }, first: first.slice() }),
    };
}
