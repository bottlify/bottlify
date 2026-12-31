/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The live regions told whole (`regionRows`, a run under observation): what each holds and what
 * forming it was told, so two runtimes' can be laid side by side
 * (`tools/translator/two-writers.mjs`) - two executors of one process, whose translations have
 * the same bytes where these say the same.
 */

/** @typedef {import('./state.js').RegionRecord} RegionRecord */

/**
 * `top`: the x87 top it was formed for, -1 where any does. `form`: what else it was compiled for.
 * `wasm`: its share of its module's bytes by its guest code's. `module`: the stored module it runs
 * in, whole, or `cutFrom`, the one it was cut out of; `in`, the number of the module among those
 * held, stored or not, -1 for none. `name`: its function's in either. `age`: the
 * windows since it was last entered (`entered.js`). `spans`: each block's start and end in turn.
 * @typedef {{ entry: number, hash: string, top: number, form: string, wasm: number,
 *     module: string | null, cutFrom: string | null, in: number, name: string | null, age: string | null,
 *     spans: number[], targets: [number, number[]][], stops: number[],
 *     bases: [number, number][] }} HeldRow
 */

/** The ways a region is compiled that its record names (`RegionRecord`). */
const FORMS = /** @type {const} */ (['wide', 'narrow', 'floats', 'loose', 'wrapped', 'flat',
    'checked', 'copies', 'ownWindows']);

/** What else than its top a region was compiled for. @param {RegionRecord} record */
export const formOf = record=>FORMS.filter(name=>record[name] === true).join(' ');

/** What an instance exports a function as.
 * @param {WebAssembly.Instance | undefined} instance @param {unknown} fn */
const nameIn = (instance, fn)=>(fn === undefined ? null
    : Object.entries(instance?.exports ?? {}).find(([, one])=>one === fn)?.[0] ?? null);

/**
 * @param {Iterable<RegionRecord>} regions
 * @param {(record: RegionRecord) => [number, number][]} spansOf
 * @param {(instance: WebAssembly.Instance) => string | undefined} keyOf  the stored module an
 *     instance is of, whole
 * @param {{ fnOf: (record: RegionRecord) => unknown, ageOf: (record: RegionRecord) => string }}
 *     [told]
 * @returns {HeldRow[]}
 */
export function heldRows(regions, spansOf, keyOf, told = undefined){
    const rows = [...regions].map(record=>({ record, spans: spansOf(record) }));
    /** @param {[number, number][]} spans */
    const guest = spans=>spans.reduce((sum, [start, end])=>sum + end - start, 0);
    /** By module, the guest bytes of its live regions. @type {Map<object, number>} */
    const live = new Map();
    /** Each such module's number. @type {Map<object, number>} */
    const numbers = new Map();
    for (const { record: { held }, spans } of rows)
    {
        if (held)
        {
            live.set(held, (live.get(held) ?? 0) + guest(spans));
            numbers.has(held) || numbers.set(held, numbers.size);
        }
    }
    return rows.map(({ record, spans })=>{
        const { held } = record;
        const module = held && keyOf(held.instance);
        // Its functions no region runs any more are none of these regions' bytes.
        const bytes = !held ? 0 : held.functions > 0
            ? held.bytes * Math.min(1, held.records.size / held.functions) : held.bytes;
        return {
            entry: record.entry,
            hash: record.hash,
            top: record.anyTop ? -1 : record.entryTop,
            form: formOf(record),
            wasm: held ? Math.round(bytes * guest(spans) / Math.max(1, live.get(held) ?? 1)) : 0,
            module: module ?? null,
            cutFrom: module === undefined ? record.moduleKey ?? null : null,
            in: held ? numbers.get(held) ?? -1 : -1,
            name: nameIn(held?.instance, told?.fnOf(record)),
            age: told?.ageOf(record) ?? null,
            spans: spans.flat(),
            targets: record.targets ?? [],
            stops: record.stops ?? [],
            bases: record.bases ?? [],
        };
    });
}

/**
 * The held modules by their bytes' digest and the regions by entry, guest bytes' hash and x87
 * top, each with its wasm bytes (`heldDigests`).
 *
 * @param {Iterable<import('./state.js').Held>} held
 * @param {(instance: WebAssembly.Instance) => string | undefined} keyOf
 * @param {(record: RegionRecord) => [number, number][]} spansOf
 * @returns {{ modules: [string, number][], regions: [string, number][] }}
 */
export function heldDigests(held, keyOf, spansOf){
    const all = [...held];
    return { modules: all.map(({ instance, bytes })=>[keyOf(instance) ?? '', bytes]),
        regions: heldRows(all.flatMap(({ records })=>[...records]), spansOf, keyOf).map(
            ({ entry, hash, top, wasm })=>[`${entry.toString(16)}/${hash}/${top}`, wasm]) };
}
