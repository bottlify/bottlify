/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a translator makes for a region - objects, lists, closures, strings, tables' views - as
 * it forms and emits one, counted at each place of cork's source (`tools/lib/made-sites.mjs`)
 * over the emit corpus, at both widths, and apart from it over every form of the hardware
 * corpora, whose rare ones a program's regions hardly meet (`forms32`, `forms64`).
 * A load translates thousands of regions one after another, and a phone's tab dies of the
 * collector's peaks: what lives as long as one region is the thread's, written over by the next.
 *
 *     node tools/checks/check-region-makes.mjs [--write] [--list [N]]
 *   --write   keep the counts found in `region-makes.json`
 *   --list    the functions that make most, N of them (30)
 *
 * Apart from those, the room lists took as they grew, in elements: a list emptied by `length = 0`
 * gives its room up and grows again for every region, and is made but once.
 * Counted on the second pass, so what is made once a thread is not in it. Fails where a function
 * makes more than it is kept to, and where the whole is under what is kept: the gain is kept.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { isMain, number } from '../lib/common.mjs';
import { countMade } from '../lib/made-sites.mjs';

const KEPT = new URL('./region-makes.json', import.meta.url);
const CORK = new URL('../../modules/cork/src/', import.meta.url);
/** Regions taken from each image, and how many a batch asks for. */
const REGIONS = 8;
const ASKED = 4;
const AT = 0x401000;

/** `by` function what it made; `room`, all and `rooms` by function, what its lists grew by.
 * @typedef {{ regions: number, made: number, by: Record<string, number>, room: number,
 *     rooms: Record<string, number> }} Makes */

/**
 * What is wrong with the counts found against the kept ones, a line each.
 * @param {string} name @param {Makes} found @param {Makes | undefined} kept
 * @returns {string[]}
 */
export function verdict(name, found, kept){
    if (kept === undefined || kept.regions !== found.regions)
    {
        return [`${name}: counted over ${found.regions} regions, kept over ${
            kept?.regions ?? 'none'} (--write)`];
    }
    const more = [...grown(found.by, kept.by)
        .map(owner=>`${owner} makes ${found.by[owner]}, kept ${kept.by[owner] ?? 0}`),
    ...grown(found.rooms, kept.rooms).map(owner=>
        `${owner} grows lists by ${found.rooms[owner]}, kept ${kept.rooms[owner] ?? 0}`)];
    return (more.length === 0 && (found.made < kept.made || found.room < kept.room)
        ? [`${found.made} made and room for ${found.room}, kept ${kept.made} and ${
            kept.room}: keep the gain with --write`] : more).map(line=>`${name}: ${line}`);
}

/** The names whose count is over the kept one. @param {Record<string, number>} found
 * @param {Record<string, number>} kept */
const grown = (found, kept)=>Object.keys(found).filter(name=>found[name] > (kept[name] ?? 0));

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
    return { regions, ...sums(made) };
}

/** What was counted, by function. @param {import('../lib/made-sites.mjs').Made} made */
function sums(made){
    const by = byFunction(made, kind=>kind !== 'room');
    const rooms = byFunction(made, kind=>kind === 'room');
    return { made: total(by), by, room: total(rooms), rooms };
}

/**
 * The programs of a hardware corpus each of which has a form none before it had: an operation
 * with its operands' kinds and sizes, and bytes without a name by the first two of them.
 *
 * @param {{ code: string, text: string }[]} cases @returns {string[]}
 */
export function formsOf(cases){
    const seen = new Set();
    return cases.filter(({ code, text })=>{
        const before = seen.size;
        text.split(';').forEach(one=>seen.add(one.includes('.byte') ? code.slice(0, 4)
            : one.trim().replace(/\[.*?\]/g, '[]').replace(/-?\b(0x[0-9a-f]+|\d+)\b/g, 'N')
                .replace(/\b(xmm|mm)\d+/g, '$1').replace(/st\(\d\)/g, 'st')));
        return seen.size > before;
    }).map(({ code })=>code);
}

/** What the forms of the hardware make, loose and precise, for a process of more executors than
 * one, whose locked ones are atomic.
 * @param {32 | 64} bits @param {import('../lib/made-sites.mjs').Made} made @returns {Promise<Makes>} */
async function formMakes(bits, made){
    const { regionModule } = await import('../../modules/cork/src/region-module.js');
    const { HOST } = await import('../lib/emit-corpus.mjs');
    const { cases } = JSON.parse(gunzipSync(readFileSync(
        new URL(`x${bits === 64 ? 64 : 86}-corpus.json.gz`, CORK))).toString());
    // A `jz` after each reads its flags.
    const codes = formsOf(cases).map(code=>Uint8Array.from([...Buffer.from(code, 'hex'), 0x74, 1,
        0x90, 0xf4]));
    for (const pass of [0, 1])
    {
        pass === 1 && made.counts.fill(0);
        for (const code of codes)
        {
            for (const precise of [false, true])
            {
                regionModule({ code, at: AT, entry: AT, hash: true, looseStacks: !precise, precise,
                    atomic: true, processors: 3, hostFeatures: HOST, bits,
                    ...bits === 64 ? { space: 8 * 2 ** 30 } : {} });
            }
        }
    }
    return { regions: 2 * codes.length, ...sums(made) };
}

/** @param {Record<string, number>} counts */
const total = counts=>Object.values(counts).reduce((sum, count)=>sum + count, 0);

/** The counts of the sites of some kinds, by function, in the names' order.
 * @param {import('../lib/made-sites.mjs').Made} made @param {(kind: string) => boolean} which */
function byFunction({ sites, counts }, which){
    /** @type {Record<string, number>} */
    const by = {};
    sites.forEach(({ file, owner, kind }, at)=>{
        const name = `${file} ${owner}`;
        if (counts[at] > 0 && which(kind))
        {
            by[name] = (by[name] ?? 0) + counts[at];
        }
    });
    return Object.fromEntries(Object.entries(by).sort(([a], [b])=>(a < b ? -1 : 1)));
}

/** @param {string[]} argv */
async function main(argv){
    const made = countMade(CORK);
    const { placeTestWorkspace } = await import('../../modules/cork/src/testing/workspace.fixture.js');
    await placeTestWorkspace();
    /** @type {Record<string, Makes>} */
    const found = {};
    for (const [name, bits, count] of /** @type {const} */ ([['32', 32, makesOf],
        ['64', 64, makesOf], ['forms32', 32, formMakes], ['forms64', 64, formMakes]]))
    {
        const { regions, made: all, by, room, rooms } = found[name] = await count(bits, made);
        for (const [what, counts] of argv.includes('--list')
            ? /** @type {const} */ ([['made', by], ['room', rooms]]) : [])
        {
            Object.entries(counts).sort(([, a], [, b])=>b - a).slice(0, number(argv, '--list', 30))
                .forEach(([owner, times])=>console.log(
                    `${(times / regions).toFixed(1).padStart(7)} ${what}  ${owner}`));
        }
        console.log(`region makes ${name}: ${(all / regions).toFixed(1)} a region (${all} by ${
            Object.keys(by).length} functions, ${regions} regions), and lists grow by ${
            (room / regions).toFixed(1)} elements`);
    }
    if (argv.includes('--write'))
    {
        writeFileSync(KEPT, `${JSON.stringify(found, null, 1)}\n`);
        return 0;
    }
    const kept = JSON.parse(readFileSync(KEPT, 'utf8'));
    const wrong = Object.keys(found).flatMap(name=>verdict(name, found[name], kept[name]));
    wrong.forEach(line=>console.error(`region-makes: ${line}`));
    return wrong.length > 0 ? 1 : 0;
}

if (isMain(import.meta.url))
{
    process.exitCode = await main(process.argv.slice(2));
}
