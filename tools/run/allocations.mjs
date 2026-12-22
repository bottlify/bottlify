/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many bytes the engine allocates a host call and a frame, and where: a
 * frame program (Direct3D 8, Direct3D 9, OpenGL, from `tools/fixtures/`) run
 * in node over the fake GPU, twice, with few frames and with many, under V8's
 * sampling heap profiler (the objects collected meanwhile included). The
 * difference between the two runs over the difference in frames is the
 * frame's cost alone -- the start, the translation of the program's code and
 * the device's creation cancel out -- and over the difference in the bridge's
 * host calls, a call's. The sites are the same difference per function, the
 * largest first: the allocations to remove. Two runs of one engine differ by
 * a tenth: `--runs N` measures N pairs and reports the median, each pair's
 * figure beside it, and the median pair's sites. Each thread apart: the engine's
 * (the program's own), and the executors' together, a program thread being on
 * whichever is free.
 *
 *   node tools/run/allocations.mjs [--program d3d8,d3d9,gl,gl-vsync,threads] [--frames 20,80]
 *       [--draws 50] [--interval 512] [--top 15] [--runs 1] [--root DIR] [--json]
 *
 * The sampler counts a typed array's header, not its backing store, which
 * lives outside the JS heap (`tools/fixtures/allocation.mjs` reads those for
 * one function). A sampled figure is an estimate: the interval is the grain,
 * and a site under a few intervals a frame is noise. The fake GPU's own sites
 * (`fake-device.js`) are the stand-in's, not the engine's; it finishes what
 * was submitted every millisecond, so the frame-latency bound holds the
 * program as a browser's device does.
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { d3d8FramesProgram } from '../fixtures/d3d8-frames-program.mjs';
import { framesProgram } from '../fixtures/d3d9-frames-program.mjs';
import { glFramesProgram } from '../fixtures/gl-frames-program.mjs';
import { threadsProgram } from '../fixtures/threads-program.mjs';
import { heapSites, siteLabel } from '../lib/heap-sites.mjs';
import { MAIN, sampleHeaps } from '../lib/node-heaps.mjs';

const args = process.argv.slice(2);
/** @param {string} name @param {string} fallback */
const flag = (name, fallback)=>(args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const rootDir = resolve(flag('--root', '.'));
const root = pathToFileURL(`${rootDir}/`).href;
const programs = flag('--program', 'd3d8,d3d9,gl').split(',');
const [fewFrames, manyFrames] = flag('--frames', '20,80').split(',').map(Number);
const draws = Number(flag('--draws', '50'));
const interval = Number(flag('--interval', '512'));
const top = Number(flag('--top', '15'));
const runs = Number(flag('--runs', '1'));
const json = args.includes('--json');
if (!(runs >= 1))
{
    throw new Error(`--runs ${runs}: one or more`);
}
if (!(manyFrames > fewFrames))
{
    throw new Error(`--frames ${fewFrames},${manyFrames}: the second must be more than the first`);
}

const { createApp } = await import(`${root}modules/core/src/app.js`);
const { createFakeDevice } = await import(
    `${root}modules/core/src/layers/graphics/webgpu/internal/fake-device.js`);

/**
 * Each program, and the calls into its API it makes a frame: most go through
 * the command rings' guest routines and reach the host as a batch, so the
 * bridge's count of host calls is not the program's.
 * @type {Record<string, { build: (frames: number) => Uint8Array, calls: number,
 *     cores?: number }>}
 */
const BUILD = {
    // Clear, Lock, Unlock, BeginScene, EndScene, Present; seven a draw.
    d3d8: { build: frames=>d3d8FramesProgram({ frames, draws }), calls: 6 + 7 * draws },
    // Clear, BeginScene, EndScene, Present; three a draw.
    d3d9: { build: frames=>framesProgram({ frames, draws, queries: 0, immediate: true }),
        calls: 4 + 3 * draws },
    // glClear, SwapBuffers; twelve a draw.
    gl: { build: frames=>glFramesProgram({ frames, draws }), calls: 2 + 12 * draws },
    // The same frames held to the vertical blank: the run loop's waits for it.
    'gl-vsync': { build: frames=>glFramesProgram({ frames, draws, vsync: true }),
        calls: 2 + 12 * draws },
    // A round: each of two workers' call into the host, on three executors.
    threads: { build: rounds=>threadsProgram({ rounds, threads: 2 }), calls: 2, cores: 3 },
};

/** The threads of a run by what they do: this one's the engine, the executors one kind. */
const kindOf = (/** @type {string} */ thread)=>(thread === MAIN ? 'engine'
    : thread.startsWith('executor') ? 'executors' : thread);

/** Each site with the built-ins that made its bytes, as last met. @type {Map<string, string>} */
const labels = new Map();

/**
 * One run of a program under the sampler.
 * @param {string} kind @param {number} frames
 */
async function measure(kind, frames){
    // A device that says when it finished (`workDone`), every millisecond all
    // that was submitted: without it the frame-latency bound holds nothing, the
    // program runs dozens of frames ahead and every frame makes its own arena,
    // which no browser's device lets happen. No log of the calls (`quiet`): the
    // stand-in's own garbage is not the engine's.
    const gpu = createFakeDevice({ workDone: true, quiet: true });
    const pace = setInterval(()=>gpu.finish(), 1);
    Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const heaps = await sampleHeaps({ interval });
    const { cores } = BUILD[kind];
    const app = await createApp({ executable: BUILD[kind].build(frames),
        imagePath: 'C:\\frames.exe',
        ...(cores ? { cpu: { cores } } : {}),
        device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
            adapter: { vendor: 'fake', architecture: '', description: 'stand-in' } } });
    /** @type {string[]} */
    const divergences = [];
    app.on('divergence', (/** @type {any} */ said)=>divergences.push(said.detail));
    /** @type {number | undefined} */
    let code;
    // The run alone: what making the machine allocated is no frame's, and its size is noise.
    const before = new Map((await heaps.begin()).map(({ name, profile })=>[name, profile]));
    /** @type {{ name: string, profile: any }[]} */
    let profiles;
    try
    {
        code = await app.run({ timeoutMs: 600000 });
    }
    finally
    {
        try
        {
            profiles = await heaps.end();
        }
        finally
        {
            heaps.stop();
        }
    }
    const calls = app.diagnostics().find((/** @type {any} */ layer)=>layer.name === 'bridge')
        ?.metrics?.calls;
    await app.dispose();
    clearInterval(pace);
    if (code !== 0)
    {
        throw new Error(`${kind} ${frames} frames exited ${code}: ${divergences.slice(0, 3)}`);
    }
    if (typeof calls !== 'number')
    {
        throw new Error('the bridge reported no count of host calls');
    }
    /** @type {Map<string, Map<string, number>>} */
    const threads = new Map();
    for (const { name, profile } of profiles)
    {
        const sites = threads.get(kindOf(name)) ?? new Map();
        threads.set(kindOf(name), sites);
        for (const one of heapSites(profile, before.get(name)).sites)
        {
            sites.set(one.site, (sites.get(one.site) ?? 0) + one.bytes);
            labels.set(one.site, siteLabel(one));
        }
    }
    return { calls, threads, divergences: divergences.length };
}

/**
 * What a thread's sites made more in one run than in another, and their sum.
 * @param {Map<string, number>} many @param {Map<string, number>} few
 */
const past = (many, few)=>{
    const sites = new Map([...many].map(([site, value])=>[site, value - (few.get(site) ?? 0)]));
    for (const [site, value] of few)
    {
        if (!many.has(site))
        {
            sites.set(site, -value);
        }
    }
    return { sites, bytes: [...sites.values()].reduce((sum, value)=>sum + value, 0) };
};

/** @type {any[]} */
const results = [];
for (const kind of programs)
{
    if (!BUILD[kind])
    {
        throw new Error(`--program ${kind}: one of ${Object.keys(BUILD).join(', ')}`);
    }
    // A first run warms node's own caches (module loading, the compiler's
    // code): the two measured runs then differ only in frames.
    await measure(kind, 2);
    const frames = manyFrames - fewFrames;
    /** @type {{ calls: number, divergences: number,
     *     threads: Map<string, ReturnType<typeof past>> }[]} */
    const pairs = [];
    for (let run = 0; run < runs; run++)
    {
        const few = await measure(kind, fewFrames);
        const many = await measure(kind, manyFrames);
        pairs.push({ calls: many.calls - few.calls, divergences: many.divergences,
            threads: new Map([...many.threads].map(([thread, sites])=>
                [thread, past(sites, few.threads.get(thread) ?? new Map())])) });
    }
    const calls = BUILD[kind].calls;
    const threads = [...pairs[0].threads.keys()].map(thread=>{
        // The pair of the thread's median figure, its sites with it.
        const all = pairs.map(pair=>pair.threads.get(thread) ?? past(new Map(), new Map()));
        const middle = all.slice().sort((a, b)=>a.bytes - b.bytes)[(runs - 1) >> 1];
        return { thread, bytesPerFrame: Math.round(middle.bytes / frames),
            bytesPerCall: Math.round(middle.bytes / frames / calls),
            runs: all.map(one=>Math.round(one.bytes / frames)),
            sites: [...middle.sites].filter(([, value])=>value > 0)
                .sort((a, b)=>b[1] - a[1]).slice(0, top)
                .map(([site, value])=>({ site: labels.get(site),
                    perFrame: Math.round(value / frames) })) };
    });
    results.push({ program: kind, frames: [fewFrames, manyFrames], draws, interval,
        callsPerFrame: calls, hostCallsPerFrame: Math.round(pairs[0].calls / frames),
        divergences: pairs[0].divergences, threads });
}

if (json)
{
    console.log(JSON.stringify(results, null, 1));
}
else
{
    console.log(`node ${process.version}; frames ${fewFrames} and ${manyFrames}, ${draws} draws a`
        + ` frame, sampled every ${interval} bytes; the difference of the two runs`);
    for (const r of results)
    {
        console.log(`\n${r.program}: ${r.callsPerFrame} calls, ${r.hostCallsPerFrame} host calls`
            + ` a frame${r.divergences ? `, ${r.divergences} divergences` : ''}`);
        for (const { thread, bytesPerFrame, bytesPerCall, runs: each, sites } of r.threads)
        {
            console.log(`  ${thread}: ${bytesPerFrame} bytes a frame${each.length > 1
                ? ` (median of ${each.join(', ')})` : ''}, ${bytesPerCall} a call`);
            for (const { site, perFrame } of sites)
            {
                console.log(`${String(perFrame).padStart(10)}  ${site}`);
            }
        }
    }
}
