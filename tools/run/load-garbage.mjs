/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The garbage of a program that loads: `tools/fixtures/load-program.mjs` run once to its end in
 * node with nothing translated or fetched before, every thread under V8's sampling heap
 * profiler, and what each JS function allocated, by thread. A game's
 * first minute is this and not the settled frame check-garbage.mjs holds, so it is a count and
 * no gate: code compiled for the first time is in it, as it is in a load.
 *
 * Two loads, the longer four times the shorter, tell what a start makes from what each
 * megabyte does.
 *
 *     node tools/run/load-garbage.mjs [--megabytes 48] [--top 15] [--interval 8192] [--json]
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import '../../modules/cork/src/testing/workspace.preload.js';
import { createApp } from '../../modules/core/src/app.js';
import { graphicsThread } from '../../modules/core/src/host/graphics-thread.fixture.js';
import { createFakeDevice }
    from '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js';
import { countedBundle, patterned } from '../fixtures/file-programs.mjs';
import { FILES, MB, loadProgram } from '../fixtures/load-program.mjs';
import { isMain, number } from '../lib/common.mjs';
import { heapSites } from '../lib/heap-sites.mjs';
import { MAIN, sampleHeaps } from '../lib/node-heaps.mjs';

/** Every other KB of a file repeats, so that its blocks are packed and unpacked. @param {number} length */
function halfPacked(length){
    const bytes = patterned(length);
    for (let at = 0; at < length; at += 2048)
    {
        bytes.fill(at >>> 11, at, at + 1024);
    }
    return bytes;
}

/** The longest a load is waited for whose routines are to be compiled. */
const REGIONS_WAIT_MS = 90_000;

/**
 * Until the translator has compiled so many regions of a program that goes on, whatever the
 * machine's load; an error past the limit, or where the program ended first.
 *
 * @param {any} app @param {Promise<number>} ran @param {number} regions
 */
async function compiledIn(app, ran, regions){
    const until = performance.now() + REGIONS_WAIT_MS;
    let ended = '';
    ran.then(code=>{
        ended = `the program exited ${code}`;
    }, error=>{
        ended = String(error?.message ?? error);
    });
    for (;;)
    {
        const compiled = app.diagnostics('cpu')[0].metrics.cork?.regions ?? 0;
        if (compiled >= regions)
        {
            return;
        }
        if (ended !== '' || performance.now() > until)
        {
            throw new Error(`not measured: ${compiled} regions of the ${regions} asked for,`
                + ` ${ended || `in ${REGIONS_WAIT_MS / 1000} s`}`);
        }
        await new Promise(done=>setTimeout(done, 20));
    }
}

/**
 * One load, counted.
 *
 * @param {{ megabytes: number, interval: number, regions?: number }} how  `regions`: so many
 *     are waited for, the program's routines called on after its load, which ends otherwise
 * @returns {Promise<{ seconds: number, read: number, compiled: any,
 *     threads: { name: string, total: number, sites: import('../lib/heap-sites.mjs').Site[] }[] }>}
 */
async function loadGarbage({ megabytes, interval, regions = 0 }){
    const heaps = await sampleHeaps({ interval, answerMs: 60_000 });
    const files = await countedBundle({ [FILES.level]: halfPacked(megabytes * MB),
        [FILES.textures]: halfPacked(megabytes * MB) }, { local: false, store: false });
    const gpu = createFakeDevice({ workDone: true, quiet: true, empty: true });
    const finishing = setInterval(()=>gpu.finish(), 1);
    Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    try
    {
        await heaps.begin();
        const began = performance.now();
        const app = await createApp({ executable: loadProgram({ megabytes, stays: regions > 0 }),
            imagePath: 'C:\\load.exe', bundle: files.bundle, memorySize: 256 * MB,
            cork: { config: { workerUrl: new URL(
                '../../modules/cork/src/runtime/translator.worker.js', import.meta.url).href } },
            device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
                adapter: { vendor: 'fake', architecture: '', description: 'stand-in' },
                openWorker: graphicsThread({ frames: 'none' }).openWorker } });
        const ran = app.run();
        const code = regions > 0 ? await compiledIn(app, ran, regions).then(()=>0) : await ran;
        const seconds = (performance.now() - began) / 1000;
        if (code !== 0)
        {
            throw new Error(`not measured: the program exited ${code}`);
        }
        const profiles = await heaps.end();
        const { cork } = app.diagnostics().find(
            (/** @type {any} */ layer)=>layer.name === 'cpu').metrics;
        await app.dispose();
        return { seconds, read: files.read.bytes, compiled: cork?.regions,
            threads: profiles.map(({ name, profile })=>({ name: name === MAIN ? 'engine' : name,
                ...heapSites(profile, { interval, host: false,
                    without: /fake-device|fake-graphics|file-programs|load-garbage/ }) }))
                .sort((a, b)=>b.total - a.total) };
    }
    finally
    {
        clearInterval(finishing);
        heaps.stop();
        await files.cleanup();
    }
}

/**
 * Two loads of the same program, one longer, as what a start makes and what each megabyte
 * after it does: by thread and site, the line through the two.
 *
 * @typedef {Awaited<ReturnType<typeof loadGarbage>> & { megabytes: number }} Load
 * @param {Load} short @param {Load} long
 */
export function apart(short, long){
    const more = long.megabytes - short.megabytes;
    /** @param {number} less @param {number} most */
    const line = (less, most)=>{
        const each = (most - less) / more;
        return { each, start: less - each * short.megabytes };
    };
    return long.threads.map(({ name, total, sites })=>{
        const before = short.threads.find(one=>one.name === name);
        const less = new Map(before?.sites.map(one=>[one.site, one.bytes]));
        return { name, ...line(before?.total ?? 0, total), sites: sites.map(({ site, bytes, via })=>
            ({ site, via: via[0]?.[0] ?? '', ...line(less.get(site) ?? 0, bytes) })) };
    }).sort((a, b)=>b.each - a.each);
}

/** A load in a process of its own, nothing compiled or kept by one before it.
 * @param {number} megabytes @param {number} interval
 * @param {number} [regions]  waited for (`loadGarbage`) @returns {Load} */
export function alone(megabytes, interval, regions = 0){
    const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--one',
        '--megabytes', String(megabytes), '--interval', String(interval),
        '--regions', String(regions)],
    { encoding: 'utf8', maxBuffer: 1 << 28 });
    if (run.status !== 0)
    {
        throw new Error(run.stderr || `a load of ${megabytes} MB ended with ${run.status}`);
    }
    return JSON.parse(run.stdout);
}

/** @param {string[]} argv */
async function main(argv){
    const megabytes = number(argv, '--megabytes', 48);
    const interval = number(argv, '--interval', 8192);
    if (argv.includes('--one'))
    {
        console.log(JSON.stringify({ megabytes, ...await loadGarbage({ megabytes, interval,
            regions: number(argv, '--regions', 0) }) }));
        return 0;
    }
    const short = alone(Math.max(1, Math.floor(megabytes / 4)), interval);
    const long = alone(megabytes, interval);
    const threads = apart(short, long);
    if (argv.includes('--json'))
    {
        console.log(JSON.stringify({ short, long, threads }, null, 1));
        return 0;
    }
    const kb = (/** @type {number} */ bytes)=>(bytes / 1024).toFixed(1).padStart(9);
    const mb = (/** @type {number} */ bytes)=>(bytes / MB).toFixed(2).padStart(8);
    const top = number(argv, '--top', 15);
    console.log(`loads of ${short.megabytes} and ${long.megabytes} steps, a MB read and a MB`
        + ` viewed each: ${short.seconds.toFixed(1)} and ${long.seconds.toFixed(1)} s,`
        + ` ${short.compiled} and ${long.compiled} regions,`
        + ` ${(long.read / MB).toFixed(0)} MB of the bundle in the longer`);
    for (const { name, each, start, sites } of threads)
    {
        console.log(`\n${name}: ${kb(each).trim()} KB a step, ${mb(start).trim()} MB to start`);
        console.log('  KB a step');
        for (const one of [...sites].sort((a, b)=>b.each - a.each).slice(0, top))
        {
            console.log(`${kb(one.each)}  ${one.site}${one.via ? `  by ${one.via}` : ''}`);
        }
        console.log('  MB to start');
        for (const one of [...sites].sort((a, b)=>b.start - a.start).slice(0, top))
        {
            console.log(`${mb(one.start)}   ${one.site}${one.via ? `  by ${one.via}` : ''}`);
        }
    }
    return 0;
}

if (isMain(import.meta.url))
{
    const code = await main(process.argv.slice(2));
    // A stand-in's timers are left: gone from here, once what was said is written out.
    process.stdout.write('', ()=>process.exit(code));
}
