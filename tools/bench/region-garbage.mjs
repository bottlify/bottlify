#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a translated region costs the JS heaps and how much of it is garbage, on the engine's
 * thread, which asks for it and takes it in, and on the translator's, which forms and emits it.
 * Loads of the regions compiled programs have (`emit-corpus.mjs`), by a 32-bit process in a run's
 * memory, as the product has it: `whole`, the regions met by the dozen; `alone`, one a batch, so
 * that a batch's own cost shows; `relinked`, gathered into larger modules meanwhile; `stored`,
 * taken from the store. A load runs in two processes, one counting every object made and one only
 * those still alive at the end; a site's garbage is the difference.
 *
 *     node tools/bench/region-garbage.mjs [--load whole,alone,relinked,stored] [--rust]
 *         [--regions 1000] [--rows 40] [--only text]
 */

import { execFile } from 'node:child_process';
import { parseArgs, promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { heapSites } from '../lib/heap-sites.mjs';
import { isMain } from '../lib/common.mjs';
import { MAIN, sampleHeaps } from '../lib/node-heaps.mjs';

const PRELOAD = new URL('../../modules/cork/src/testing/workspace.preload.js', import.meta.url);

/** Bytes between two samples. */
const INTERVAL = 256;
/** Where the programs lie, one after another, each a page's end from the next. */
const CODE = 0x100000;
/** Regions translated before the count begins: the code that does it is compiled by then. */
const WARM = 500;
/** Looks for the entries of regions asked for, 2 ms apart, before a load is given up. */
const LOOKS = 10_000;
/** The loads: how many regions are asked for at once, and what the engine is told.
 * @type {Record<string, { together: number, cork?: Record<string, unknown> }>} */
const LOADS = {
    whole: { together: 50 },
    alone: { together: 1 },
    relinked: { together: 50, cork: { relinkAfter: 64, relinkUnrun: true, relinkQuiet: 0,
        mergeAfter: 0 } },
    stored: { together: 50 },
};

/**
 * The entries whose regions hold no other's: a region that covers one is all it is given.
 * @param {Uint8Array} code @param {number[]} entries @param {number} base
 * @param {typeof import('../../modules/cork/src/region.js').formRegion} formRegion
 */
function apart(code, entries, base, formRegion){
    const covered = new Set();
    return entries.filter(entry=>{
        const blocks = formRegion(at=>code[at - base] ?? 0xf4, entry, {}).blocks
            .map(({ start })=>start);
        if (blocks.some(start=>covered.has(start)))
        {
            return false;
        }
        blocks.forEach(start=>covered.add(start));
        return true;
    });
}

/**
 * One load, the sites of each thread in bytes a region.
 * @param {{ load: string, count: number, rust: boolean, alive: boolean }} how
 *     alive: only what is still reachable at the load's end
 */
async function counted({ load, count, rust, alive }){
    // Before a worker is made: each is followed from its first instruction.
    const heaps = await sampleHeaps({ interval: INTERVAL, alive });
    const { createMemory } = await import('@bottlify/cellar');
    const { openRunCache } = await import('../../modules/core/src/process/run-cache.js');
    const { createCacheTranslationStore }
        = await import('../../modules/core/src/layers/cpu/internal/translation-store.js');
    const { createCorkHost }
        = await import('../../modules/core/src/layers/cpu/internal/cork-host.js');
    const { testAccount } = await import('../../modules/core/src/layers/cpu/testing.fixture.js');
    const engine = await import('../../modules/cork/src/index.js');
    const { formRegion } = await import('../../modules/cork/src/region.js');
    const { IMAGE_BASE, images } = await import('../lib/emit-corpus.mjs');
    const { together, cork } = LOADS[load];
    // The same programs again at other addresses till there are enough regions, never run.
    const programs = [...images(32)].map(({ code, entries })=>({ code,
        entries: apart(code, entries, IMAGE_BASE, formRegion) }));
    /** @type {{ at: number, code: Uint8Array }[]} */
    const placed = [];
    /** @type {number[]} */
    const starts = [];
    let end = CODE;
    for (let k = 0; starts.length < WARM + count; k++)
    {
        const { code, entries } = programs[k % programs.length];
        placed.push({ at: end, code });
        starts.push(...entries.map(entry=>entry - IMAGE_BASE + end));
        end = Math.ceil((end + code.length + 1) / 0x10000) * 0x10000;
    }
    starts.length = WARM + count;
    const cache = load === 'stored' ? await openRunCache({ budget: 256 << 20 }) : null;
    const store = cache && createCacheTranslationStore(cache, 'load', engine.recordFrames);
    /** @param {(host: any, ask: (from: number, to: number) => Promise<void>) => Promise<void>} go */
    const underHost = async go=>{
        const host = /** @type {any} */ (createCorkHost({ memoryBudget: testAccount(), engine,
            run: await createMemory({ memory: { hot: 2 ** 28 }, threads: 4 }),
            memorySize: 2 ** 27, space: 2 ** 31, trapPort: 0xb077, entryVector: 0x7000,
            initialStack: 0x3000000, bits: 32,
            cork: { sliceMs: Infinity, hashSlots: 1 << 16, worker: true, translators: 1,
                emitRust: rust ? 'alone' : false, relinkAfter: 0,
                ...store ? { store, bundleId: 'load' } : {}, ...cork } }));
        for (let at = CODE; at < end; at += 0x10000)
        {
            host.back(at, at + 0x10000);
        }
        placed.forEach(({ at, code })=>host.writePhysical(at, code));
        while (host.corkDiagnostics().translatorsReady !== 1)
        {
            await new Promise(resolve=>setTimeout(resolve, 10));
        }
        const runtime = host.cork();
        await go(host, async(from, to)=>{
            for (let at = from; at < to; at += together)
            {
                const now = starts.slice(at, Math.min(to, at + together));
                now.forEach(start=>runtime.noteHot(start, 0, 9));
                for (let looks = 1; !now.every(start=>runtime.entryOf(start) >= 0); looks++)
                {
                    await runtime.translatePending();
                    await new Promise(resolve=>setTimeout(resolve, 2));
                    if (looks > LOOKS)
                    {
                        throw new Error(`not measured: regions of ${load} without an entry`);
                    }
                }
            }
        });
        await runtime.flush();
    };
    if (store)
    {
        await underHost((_, ask)=>ask(0, starts.length));
    }
    /** @type {{ name: string, total: number, sites: { site: string, bytes: number,
     *     via: string[] }[] }[]} */
    let found = [];
    await underHost(async(host, ask)=>{
        await ask(0, WARM);
        const before = host.corkDiagnostics();
        await heaps.live();
        await heaps.begin();
        await ask(WARM, starts.length);
        const read = await heaps.end();
        const after = host.corkDiagnostics();
        // Each load by the road it is to measure, or it measured another.
        const by = { firsts: after.firstsApart - before.firstsApart,
            hits: after.cacheHits - before.cacheHits, relinked: after.relinked - before.relinked,
            batches: after.batchRooms.batches - before.batchRooms.batches,
            left: after.emitters?.left.regions ?? 0 };
        if ((load === 'stored' ? by.hits : by.firsts) !== count || by.left > 0
            || (load === 'relinked') !== by.relinked > 0
            || load === 'alone' && by.batches !== count)
        {
            throw new Error(`not measured: ${count} regions asked for, ${JSON.stringify(by)}`);
        }
        found = read.filter(({ name })=>name === MAIN || name.startsWith('translator'))
            .map(({ name, profile })=>{
                const { total, sites } = heapSites(profile, { host: false });
                return { name: `${load}, ${name === MAIN ? 'the engine' : 'the translator'}`,
                    total: total / count, sites: sites.map(({ site, bytes, via })=>({ site,
                        bytes: bytes / count, via: via.slice(0, 3).map(([made])=>made) })) };
            });
    });
    cache?.close();
    return found;
}

/**
 * The rows of a load on a thread: a site's garbage, all it made, its name and the built-ins that
 * made it.
 * @typedef {Awaited<ReturnType<typeof counted>>[number]} Load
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
    const { values } = parseArgs({ options: { regions: { type: 'string', default: '1000' },
        load: { type: 'string', default: 'whole,alone,relinked,stored' },
        rust: { type: 'boolean', default: false }, rows: { type: 'string', default: '40' },
        only: { type: 'string' }, count: { type: 'string' } } });
    if (values.count !== undefined)
    {
        process.stdout.write(JSON.stringify(await counted({ load: values.load,
            count: Number(values.regions), rust: values.rust, alive: values.count === 'alive' })));
        process.exit(0);
    }
    for (const load of values.load.split(','))
    {
        if (LOADS[load] === undefined)
        {
            throw new Error(`region-garbage: no load ${load}: ${Object.keys(LOADS).join(', ')}`);
        }
        const [all, alive] = await Promise.all(['all', 'alive'].map(async what=>{
            const { stdout } = await promisify(execFile)(process.execPath, ['--import',
                PRELOAD.href, fileURLToPath(import.meta.url), '--regions', values.regions,
                '--load', load, ...values.rust ? ['--rust'] : [], '--count', what],
            { maxBuffer: 1 << 28 });
            return /** @type {Load[]} */ (JSON.parse(stdout));
        }));
        all.forEach((one, i)=>console.log(`${report(one, alive[i],
            { rows: Number(values.rows), only: values.only }).join('\n')}\n`));
    }
}
