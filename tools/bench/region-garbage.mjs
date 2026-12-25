#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the engine's thread makes to take in a translated region, and how much of it is garbage:
 * a load of small regions formed and emitted by one translator beside it, then the same load
 * from the store the first one filled. Two processes, one counting every object made and one
 * only those still alive at the end; a site's garbage is the difference.
 *
 *     node tools/bench/region-garbage.mjs [--regions 3000] [--rows 40] [--only text]
 */

import { execFile } from 'node:child_process';
import { Session } from 'node:inspector/promises';
import { parseArgs, promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { heapSites } from '../lib/heap-sites.mjs';
import { isMain } from '../lib/common.mjs';

const PRELOAD = new URL('../../modules/cork/src/testing/workspace.preload.js', import.meta.url);

/** Bytes between two samples. */
const INTERVAL = 256;
/** Regions asked for at once, as a load meets them. */
const TOGETHER = 50;

/**
 * Both loads, the sites of each in bytes a region.
 * @param {number} count @param {boolean} alive  only what is still reachable at a load's end
 */
async function loads(count, alive){
    const { createMemory } = await import('@bottlify/cellar');
    const { openRunCache } = await import('../../modules/core/src/process/run-cache.js');
    const { createCacheTranslationStore }
        = await import('../../modules/core/src/layers/cpu/internal/translation-store.js');
    const recordFrames = await import('../../modules/cork/src/runtime/record-frame.js');
    const { machine, piece, translateUntil, untilTranslatorsLoaded }
        = await import('../../modules/cork/src/testing/seeded-pieces.js');
    const session = new Session();
    session.connect();
    const cache = await openRunCache({ budget: 256 << 20 });
    const store = createCacheTranslationStore(cache, 'load', recordFrames);
    const starts = Array.from({ length: count }, (_, i)=>0x2000 + i * 0x100);
    const found = [];
    for (const name of ['made', 'from the store'])
    {
        const m = machine({ store, bundleId: 'load', worker: true, translators: 1,
            run: await createMemory({ memory: { hot: 2 ** 28 }, threads: 4 }) }, { shared: true });
        starts.forEach(at=>m.write(at, piece(at, 20, 3).code));
        await untilTranslatorsLoaded(m, 1);
        await session.post('HeapProfiler.collectGarbage');
        await session.post('HeapProfiler.startSampling', { samplingInterval: INTERVAL,
            includeObjectsCollectedByMajorGC: !alive, includeObjectsCollectedByMinorGC: !alive });
        for (let from = 0; from < count; from += TOGETHER)
        {
            const now = starts.slice(from, from + TOGETHER);
            now.forEach(at=>m.runtime.noteHot(at, 0, 9));
            await translateUntil(m, ()=>now.every(at=>m.runtime.entryOf(at) >= 0));
        }
        if (alive)
        {
            await session.post('HeapProfiler.collectGarbage');
        }
        const { profile } = await session.post('HeapProfiler.stopSampling');
        const { total, sites } = heapSites(profile, { host: false });
        const { firstsApart, cacheHits } = /** @type {any} */ (m.runtime.diagnostics());
        // Each load by the road it is to measure, or it measured another.
        if ((name === 'made' ? firstsApart : cacheHits) !== count)
        {
            throw new Error(`not measured: ${firstsApart} of ${count} formed by the translator, `
                + `${cacheHits} from the store`);
        }
        await m.runtime.flush();
        found.push({ name, total: total / count, sites: sites.map(({ site, bytes, via })=>
            ({ site, bytes: bytes / count, via: via.slice(0, 3).map(([made])=>made) })) });
    }
    cache.close();
    return found;
}

/**
 * The rows of a load: a site's garbage, all it made, its name and the built-ins that made it.
 * @typedef {Awaited<ReturnType<typeof loads>>[number]} Load
 * @param {Load} all @param {Load} alive @param {{ rows: number, only?: string }} how
 */
export function report(all, alive, { rows, only = '' }){
    const kept = new Map(alive.sites.map(({ site, bytes })=>[site, bytes]));
    const listed = all.sites.map(({ site, bytes, via })=>({ site, bytes, via,
        garbage: bytes - (kept.get(site) ?? 0) })).filter(({ site })=>site.includes(only))
        .sort((a, b)=>b.garbage - a.garbage);
    return [`${all.name}: ${all.total.toFixed(0)} bytes a region, ${(all.total - alive.total)
        .toFixed(0)} of them garbage`, ' garbage     made  site  (made by)',
    ...listed.slice(0, rows).map(({ garbage, bytes, site, via })=>`${garbage.toFixed(0)
        .padStart(8)} ${bytes.toFixed(0).padStart(8)}  ${site}${via.length > 0
        ? `  (${via.join(', ')})` : ''}`)];
}

if (isMain(import.meta.url))
{
    const { values } = parseArgs({ options: { regions: { type: 'string', default: '3000' },
        rows: { type: 'string', default: '40' }, only: { type: 'string' },
        count: { type: 'string' } } });
    if (values.count !== undefined)
    {
        process.stdout.write(JSON.stringify(await loads(Number(values.regions),
            values.count === 'alive')));
        process.exit(0);
    }
    const counted = await Promise.all(['all', 'alive'].map(async what=>{
        const { stdout } = await promisify(execFile)(process.execPath, ['--import', PRELOAD.href,
            fileURLToPath(import.meta.url), '--regions', values.regions, '--count', what],
        { maxBuffer: 1 << 28 });
        return /** @type {Load[]} */ (JSON.parse(stdout));
    }));
    counted[0].forEach((all, i)=>console.log(`${report(all, counted[1][i],
        { rows: Number(values.rows), only: values.only }).join('\n')}\n`));
}
