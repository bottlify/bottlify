/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How much of a run's translated code covers the same guest code more than
 * once, read from the translations it exported (`tools/run/game.mjs
 * --export-translations FILE`, the run's store as a seed):
 *   node tools/translator/overlap.mjs <seed file>
 * The wasm of every module; by layout - one for the process's first executor,
 * one shared by the others (`sharedLayout`) - and over all: the regions, the
 * guest code their blocks span counted once a region and once in all,
 * the regions of the same bytes and top kept twice, and the blocks the most
 * regions hold. A seed is everything the run stored, regions it later let go
 * included; the live regions' own figure is the report's `overlap` line.
 */
import { readFileSync } from 'node:fs';
import { unpackSeed } from '../../modules/core/src/layers/cpu/internal/translation-store.js';
import { unframe } from '../../modules/core/src/layers/cpu/internal/record-frame.js';
import { unpackRegion } from '../../modules/cork/src/runtime/cache.js';

const [file] = process.argv.slice(2);
if (!file)
{
    console.log('usage: overlap.mjs <seed file>');
    process.exit(1);
}
const records = unpackSeed(new Uint8Array(readFileSync(file)));
if (records === null)
{
    console.log(`${file}: not a seed of this store's version`);
    process.exit(1);
}
/** @type {Map<string, any[]>} by layout id, its regions */
const byLayout = new Map();
let wasm = 0;
/** @param {string | undefined} key  a record's module key: `cork/<flags>/<layout>/...` */
const layoutOf = key=>key?.split('/')[2] ?? 'own module';
for (const [, framed] of records)
{
    const record = unframe(framed);
    if (record === null)
    {
        continue;
    }
    // A record of another emitter version is read with its own version.
    const view = new DataView(record.buffer, record.byteOffset, record.byteLength);
    const region = unpackRegion(record, view.getUint32(4, true));
    if (region === null)
    {
        continue;
    }
    // A batch's module is a record of its own, its regions' records naming it.
    wasm += region.module.length;
    if (region.labels.length > 0)
    {
        const layout = layoutOf(region.moduleKey);
        byLayout.set(layout, [...byLayout.get(layout) ?? [], region]);
    }
}

/** @param {string} name @param {any[]} regions */
const report = (name, regions)=>{
    /** @type {Map<number, number>} */
    const holders = new Map();
    /** @type {Map<number, number>} */
    const lengths = new Map();
    const shapes = new Set();
    let twins = 0;
    for (const region of regions)
    {
        const spans = region.shape?.summary?.plan.spans ?? region.labels.map(([start])=>[start,
            start]);
        for (const [start, end] of spans)
        {
            holders.set(start, (holders.get(start) ?? 0) + 1);
            lengths.set(start, end - start);
        }
        const shape = `${region.shape?.hash}/${region.entryTop}`;
        twins += shapes.has(shape) ? 1 : 0;
        shapes.add(shape);
    }
    let once = 0;
    let counted = 0;
    for (const [start, times] of holders)
    {
        once += lengths.get(start) ?? 0;
        counted += (lengths.get(start) ?? 0) * times;
    }
    const most = [...holders].sort((a, b)=>b[1] - a[1]).slice(0, 6)
        .map(([start, times])=>`0x${start.toString(16)} x${times}`);
    const each = [...holders.values()].reduce((sum, n)=>sum + n, 0) / Math.max(1, holders.size);
    console.log(`  ${name}: ${regions.length} regions; ${holders.size} blocks, held by`
        + ` ${each.toFixed(2)} regions each; guest code ${counted} bytes in the regions,`
        + ` ${once} distinct (${(counted / Math.max(1, once)).toFixed(2)}x);`
        + ` ${twins} regions of the same bytes and top as another`);
    console.log(`    held by most regions: ${most.join(', ')}`);
    return new Set(holders.keys());
};
console.log(`${file}: wasm ${(wasm / 1048576).toFixed(1)} MB`);
const sets = [...byLayout].map(([layout, regions])=>report(`layout ${layout}`, regions));
report('all', [...byLayout.values()].flat());
if (sets.length > 1)
{
    const [first, ...rest] = sets;
    const shared = [...first].filter(start=>rest.some(set=>set.has(start))).length;
    console.log(`  blocks translated under more than one layout: ${shared} of the first's`
        + ` ${first.size}`);
}
