/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a translator makes for a region - objects, lists, closures, strings, tables' views - as
 * it forms and emits one, counted at each place of cork's source (`tools/lib/made-sites.mjs`)
 * over the emit corpus, at both widths. A load translates thousands of regions one after
 * another, and a phone's tab dies of the collector's peaks: what lives as long as one region is
 * the thread's, written over by the next.
 *
 *     node tools/checks/check-region-makes.mjs [--write] [--list [N]]
 *   --write   keep the counts found in `region-makes.json`
 *   --list    the functions that make most, N of them (30)
 *
 * A list that grows is counted once, however often its room is made anew (`length = 0` gives the
 * room up): `heap-sites.mjs` shows those, under `push`.
 * Counted on the second pass, so what is made once a thread is not in it. Fails where a function
 * makes more than it is kept to, and where the whole is under what is kept: the gain is kept.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { isMain, number } from '../lib/common.mjs';
import { countMade } from '../lib/made-sites.mjs';

const KEPT = new URL('./region-makes.json', import.meta.url);
const CORK = new URL('../../modules/cork/src/', import.meta.url);
/** Regions taken from each image, and how many a batch asks for. */
const REGIONS = 8;
const ASKED = 4;
const AT = 0x401000;

/** @typedef {{ regions: number, made: number, by: Record<string, number> }} Makes */

/**
 * What is wrong with the counts found against the kept ones, a line each.
 * @param {string} bits @param {Makes} found @param {Makes | undefined} kept
 * @returns {string[]}
 */
export function verdict(bits, found, kept){
    if (kept === undefined || kept.regions !== found.regions)
    {
        return [`${bits}-bit: counted over ${found.regions} regions, kept over ${
            kept?.regions ?? 'none'} (--write)`];
    }
    const more = Object.entries(found.by).filter(([name, count])=>count > (kept.by[name] ?? 0))
        .map(([name, count])=>`${bits}-bit: ${name} makes ${count}, kept ${kept.by[name] ?? 0}`);
    return more.length === 0 && found.made < kept.made
        ? [`${bits}-bit: ${found.made} made, kept ${kept.made}: keep the gain with --write`] : more;
}

/** @param {32 | 64} bits @param {import('../lib/made-sites.mjs').Made} made @returns {Promise<Makes>} */
async function makesOf(bits, made){
    // After `countMade`: a module is counted as it is loaded.
    const { formBatch } = await import('../../modules/cork/src/runtime/first-batch.js');
    const { relinkBatch, relinkPages } = await import('../../modules/cork/src/runtime/emit-built.js');
    const { ownLayout, pagesFor, tablesSize } = await import('../../modules/cork/src/runtime/layout.js');
    const { MODE_64 } = await import('../../modules/cork/src/decode/decoder.js');
    const { HOST, images } = await import('../lib/emit-corpus.mjs');
    const layout = ownLayout({ ramSize: 16 << 20, bits });
    const pages = pagesFor(layout, tablesSize(layout));
    const form = { maxBlocks: 128, ...bits === 64 ? { mode: MODE_64 } : {} };
    // Before the count: finding an image's entries forms regions of its own.
    const programs = [...images(bits, REGIONS)];
    let regions = 0;
    for (const pass of [0, 1])
    {
        regions = 0;
        pass === 1 && made.counts.fill(0);
        for (const { code, entries } of programs)
        {
            const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
            new Uint8Array(memory.buffer).set(code, layout.ramBase + AT);
            for (let from = 0; from < entries.length; from += ASKED)
            {
                const ram = relinkPages(memory.buffer, layout, []);
                const { jobs, pages: read, over } = formBatch({ ram, form,
                    jobs: entries.slice(from, from + ASKED).map(entry=>({ entry, entryTop: 0 })),
                    around: { buffer: memory.buffer, held: null, seen: null, claimed: null,
                        stacks: null, stubs: [], most: 64, fresh: {} } });
                jobs.length > 0 && relinkBatch({ jobs, ram: { ...ram, pages: read }, form },
                    layout, HOST, {}, undefined, over);
                regions += jobs.length;
            }
        }
    }
    /** @type {Record<string, number>} */
    const by = {};
    made.sites.forEach(({ file, owner }, at)=>{
        if (made.counts[at] > 0)
        {
            const name = `${file} ${owner}`;
            by[name] = (by[name] ?? 0) + made.counts[at];
        }
    });
    return { regions, made: made.counts.reduce((sum, count)=>sum + count, 0),
        by: Object.fromEntries(Object.entries(by).sort(([a], [b])=>(a < b ? -1 : 1))) };
}

/** @param {string[]} argv */
async function main(argv){
    const made = countMade(CORK);
    const { placeTestWorkspace } = await import('../../modules/cork/src/testing/workspace.fixture.js');
    await placeTestWorkspace();
    /** @type {Record<string, Makes>} */
    const found = {};
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        const { regions, made: all, by } = found[bits] = await makesOf(bits, made);
        if (argv.includes('--list'))
        {
            Object.entries(by).sort(([, a], [, b])=>b - a).slice(0, number(argv, '--list', 30))
                .forEach(([name, count])=>console.log(
                    `${(count / regions).toFixed(1).padStart(7)}  ${name}`));
        }
        console.log(`region makes ${bits}-bit: ${(all / regions).toFixed(1)} a region (${all} by ${
            Object.keys(by).length} functions, ${regions} regions)`);
    }
    if (argv.includes('--write'))
    {
        writeFileSync(KEPT, `${JSON.stringify(found, null, 1)}\n`);
        return 0;
    }
    const kept = JSON.parse(readFileSync(KEPT, 'utf8'));
    const wrong = Object.keys(found).flatMap(bits=>verdict(bits, found[bits], kept[bits]));
    wrong.forEach(line=>console.error(`region-makes: ${line}`));
    return wrong.length > 0 ? 1 : 0;
}

if (isMain(import.meta.url))
{
    process.exitCode = await main(process.argv.slice(2));
}
