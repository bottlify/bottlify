/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a translator's thread takes to form and emit its first thousand regions, and the same once
 * its own code is warm: the price of JavaScript that is not compiled yet, which every translator
 * of every program pays at its start. Forming and emitting alone, as `translator.worker.js` calls
 * them (`formBatch`, `relinkBatch`), four regions asked for a batch: no compiling of the wasm, no
 * packing, no messages. The code is minified as the product's is; the regions are of the emit
 * corpus, all different, found beforehand so that finding them warms nothing.
 *
 *     node tools/bench/translator-ramp.mjs [--runs 10] [--engines node,bun] [--json]
 *         [--regions FILE]   writes the regions there as JSON and ends: by width, images as
 *             `{ code (base64, at 0x401000), entries }`, for another translator to be timed on
 *
 * Milliseconds are the machine's, and another load on it raises them all: read the shares.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REPO_ROOT, isMain, number, option } from '../lib/common.mjs';

/** Regions of the first stretch, and of the one measured warm. */
const FIRST = 1000;
/** How many times the first stretch is gone over again before warm is measured. */
const AGAIN = 4;
const ASKED = 4;
const AT = 0x401000;
const ENGINES = /** @type {Record<string, string>} */ ({ node: process.execPath, bun: 'bun' });
const CORK = pathToFileURL(join(REPO_ROOT, 'modules/cork/src/')).href;

/** @typedef {{ code: string, entries: number[] }} Image */
/** @typedef {{ cold: number, same: number, warm: number, curve: number[] }} Ramp  ms a region */

/** The corpus's regions by width, with what they weigh. */
async function regionsOf(){
    const { images } = await import('../lib/emit-corpus.mjs');
    const { placeTestWorkspace } = await import(`${CORK}testing/workspace.fixture.js`);
    await placeTestWorkspace();
    /** @type {Record<string, Image[]>} */
    const out = {};
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        out[bits] = [...images(bits, 400)].map(({ code, entries })=>({ entries: [...entries],
            code: Buffer.from(code).toString('base64') }));
    }
    return out;
}

/** The translator's path in one minified module, as the product is built. @param {string} dir */
function build(dir){
    const entry = join(dir, 'entry.mjs');
    writeFileSync(entry, [['testing/workspace.fixture.js', 'placeTestWorkspace'],
        ['runtime/first-batch.js', 'formBatch'],
        ['runtime/emit-built.js', 'relinkBatch, relinkPages'],
        ['runtime/layout.js', 'ownLayout, pagesFor, tablesSize'],
        ['decode/decoder.js', 'MODE_64']].map(([file, names])=>
        `export { ${names} } from ${JSON.stringify(fileURLToPath(CORK + file))};`).join('\n'));
    const { status, stderr } = spawnSync(join(REPO_ROOT, 'node_modules/.bin/esbuild'), [entry,
        '--bundle', '--minify', '--format=esm', '--platform=node', '--log-level=error',
        '--define:import.meta.BOTTLIFY_DIAGNOSTICS=false', `--outfile=${join(dir, 'path.mjs')}`],
    { encoding: 'utf8' });
    if (status !== 0)
    {
        throw new Error(`esbuild: ${stderr}`);
    }
}

/** One process's ramp. @param {string} dir @param {32 | 64} bits @returns {Promise<Ramp>} */
async function rampHere(dir, bits){
    const path = await import(pathToFileURL(join(dir, 'path.mjs')).href);
    await path.placeTestWorkspace();
    /** @type {Image[]} */
    const work = JSON.parse(readFileSync(join(dir, 'regions.json'), 'utf8'))[bits];
    const layout = path.ownLayout({ ramSize: 16 << 20, bits });
    const pages = path.pagesFor(layout, path.tablesSize(layout));
    const form = bits === 64 ? { mode: path.MODE_64 } : {};
    const memories = work.map(({ code })=>{
        const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
        new Uint8Array(memory.buffer).set(Buffer.from(code, 'base64'), layout.ramBase + AT);
        return memory;
    });
    // By turns from every image, as a program's threads ask for code of all its libraries.
    /** @type {[number, number[]][]} */
    const batches = [];
    for (let from = 0; work.some(({ entries })=>from < entries.length); from += ASKED)
    {
        work.forEach(({ entries }, image)=>from < entries.length
            && batches.push([image, entries.slice(from, from + ASKED)]));
    }
    let at = 0;
    /** Goes on until so many regions were made or a batch is reached: ms a region.
     * @param {number} wanted @param {number} [end] */
    const stretch = (wanted, end = batches.length)=>{
        const began = performance.now();
        let made = 0;
        while (made < wanted && at < end)
        {
            const [image, entries] = batches[at++];
            const { buffer } = memories[image];
            const ram = path.relinkPages(buffer, layout, []);
            const { jobs, pages: read, over } = path.formBatch({ ram, form,
                jobs: entries.map(entry=>({ entry, entryTop: 0 })),
                around: { buffer, held: null, seen: null, claimed: null, stacks: null, stubs: [],
                    most: 64, fresh: {} } });
            jobs.length > 0 && path.relinkBatch({ jobs, ram: { ...ram, pages: read }, form },
                layout, { simd: true, tailCalls: true }, {}, undefined, over);
            made += jobs.length;
        }
        return (performance.now() - began) / made;
    };
    const curve = Array.from({ length: 10 }, ()=>stretch(FIRST / 10));
    const end = at;
    let same = 0;
    for (let time = 0; time <= AGAIN; time++)
    {
        at = 0;
        same = stretch(Infinity, end);
    }
    return { cold: curve.reduce((sum, ms)=>sum + ms, 0) / curve.length, same,
        warm: stretch(FIRST), curve };
}

/** @param {number[]} list */
const median = list=>[...list].sort((a, b)=>a - b)[list.length >> 1];

/** @param {string[]} argv */
async function main(argv){
    const one = option(argv, '--one', undefined);
    if (one !== undefined)
    {
        console.log(JSON.stringify(await rampHere(one, /** @type {32 | 64} */ (
            number(argv, '--bits', 32)))));
        return 0;
    }
    const regions = JSON.stringify(await regionsOf());
    const file = option(argv, '--regions', undefined);
    if (file !== undefined)
    {
        writeFileSync(file, regions);
        return 0;
    }
    const dir = mkdtempSync(join(tmpdir(), 'bottlify-ramp-'));
    try
    {
        build(dir);
        writeFileSync(join(dir, 'regions.json'), regions);
        /** @type {Record<string, Ramp[]>} */
        const runs = {};
        for (let run = number(argv, '--runs', 10); run > 0; run--)
        {
            for (const bits of ['32', '64'])
            {
                for (const engine of (option(argv, '--engines', 'node,bun') ?? '').split(','))
                {
                    const { status, stdout, stderr } = spawnSync(ENGINES[engine] ?? engine,
                        [fileURLToPath(import.meta.url), '--one', dir, '--bits', bits],
                        { encoding: 'utf8' });
                    if (status !== 0)
                    {
                        throw new Error(`not measured, ${engine}: ${stderr}`);
                    }
                    (runs[`${engine} ${bits}-bit`] ??= []).push(JSON.parse(stdout));
                }
            }
        }
        if (argv.includes('--json'))
        {
            console.log(JSON.stringify(runs));
            return 0;
        }
        for (const [name, ramps] of Object.entries(runs))
        {
            const [cold, same, warm] = /** @type {const} */ (['cold', 'same', 'warm'])
                .map(part=>median(ramps.map(ramp=>ramp[part])).toFixed(2));
            const curve = Array.from({ length: 10 }, (_, k)=>
                median(ramps.map(ramp=>ramp.curve[k])).toFixed(1)).join(' ');
            console.log(`${name}: ms a region, the first ${FIRST} ${cold}, the same warm ${same
            }, others warm ${warm}; by hundreds ${curve} (${ramps.length} runs, median)`);
        }
        return 0;
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    process.exitCode = await main(process.argv.slice(2));
}
