#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The GPU's vertex, index and constant buffers of a run's saved report by their labels: how many,
 * the bytes the program asked for, what the device holds for them past that, and the spare
 * backings of renames. Of two reports, what the second has over the first.
 *
 *   node tools/lib/report-buffers.mjs <report.json> [<later report.json>]
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** @typedef {{ count: number, asked: number, past: number, spare: number, spares: number }} Kind */

/**
 * Every buffer a report lists (`backend.diagnostics`), wherever it lies in it.
 *
 * @param {any} report @returns {any[]}
 */
export function buffersOf(report){
    /** @type {any[]} */
    const found = [];
    const walk = (/** @type {any} */ value)=>{
        if (value === null || typeof value !== 'object')
        {
            return;
        }
        if (Array.isArray(value) && value[0]?.label !== undefined
            && value[0].capacity !== undefined)
        {
            found.push(...value);
            return;
        }
        Object.values(value).forEach(walk);
    };
    walk(report);
    return found;
}

/** @param {any[]} buffers @returns {Map<string, Kind>} by their labels, the numbers aside */
export function byKind(buffers){
    /** @type {Map<string, Kind>} */
    const kinds = new Map();
    for (const { label, size, capacity, pooled = 0 } of buffers)
    {
        const name = String(label).replace(/\d+/g, 'N');
        const kind = kinds.get(name) ?? { count: 0, asked: 0, past: 0, spare: 0, spares: 0 };
        kinds.set(name, kind);
        kind.count++;
        kind.asked += size;
        kind.past += capacity - size;
        kind.spares += pooled;
        kind.spare += pooled * capacity;
    }
    return kinds;
}

/** @param {Map<string, Kind>} kinds @param {Map<string, Kind>} [before] @returns {string[]} */
export function describeKinds(kinds, before){
    if (kinds.size === 0)
    {
        return ['not measured: the report lists no buffer'];
    }
    const names = [...new Set([...kinds.keys(), ...before?.keys() ?? []])];
    const rows = names.map(name=>{
        const of = (/** @type {keyof Kind} */ what)=>(kinds.get(name)?.[what] ?? 0)
            - (before?.get(name)?.[what] ?? 0);
        return { name, count: of('count'), asked: of('asked'), past: of('past'),
            spare: of('spare'), spares: of('spares') };
    });
    rows.sort((a, b)=>b.asked + b.past + b.spare - a.asked - a.past - a.spare);
    const sum = (/** @type {'count' | 'asked' | 'past' | 'spare' | 'spares'} */ what)=>
        rows.reduce((all, row)=>all + row[what], 0);
    const all = { name: 'all', count: sum('count'), asked: sum('asked'), past: sum('past'),
        spare: sum('spare'), spares: sum('spares') };
    const MB = (/** @type {number} */ bytes)=>(bytes / 1048576).toFixed(2).padStart(8);
    return [`${before ? 'more than before' : 'held'}: buffers, MB the program asked for, MB past`
        + ' that, MB of spare backings (how many)',
    ...[all, ...rows].map(row=>`${String(row.count).padStart(7)} ${MB(row.asked)} ${
        MB(row.past)} ${MB(row.spare)} (${row.spares})  ${row.name}`)];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
{
    const [first, second] = process.argv.slice(2);
    if (!first)
    {
        console.error('usage: report-buffers.mjs <report.json> [<later report.json>]');
        process.exit(2);
    }
    const kindsIn = (/** @type {string} */ path)=>
        byKind(buffersOf(JSON.parse(readFileSync(path, 'utf8'))));
    const before = kindsIn(first);
    console.log(describeKinds(before).join('\n'));
    if (second)
    {
        const after = kindsIn(second);
        console.log(['', ...describeKinds(after), '', ...describeKinds(after, before)].join('\n'));
    }
}
