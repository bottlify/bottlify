/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One scenario of the garbage gate (`check-garbage.mjs`): a program that runs one path of
 * the engine for ever, left to settle, then three windows under V8's sampling heap profiler
 * on every thread. Prints, a thread, each window's steps and its sites with the bytes of
 * objects, or of boxed numbers.
 *
 *     node tools/checks/garbage-run.mjs <scenario> objects|numbers
 */

import { setTimeout as sleep } from 'node:timers/promises';
import '../../modules/cork/src/testing/workspace.preload.js';
import { createApp, pagePacing } from '../../modules/core/src/app.js';
import { graphicsThread } from '../../modules/core/src/host/graphics-thread.fixture.js';
import { openEngineEnd, placePageLink } from '../../modules/core/src/host/page-link.js';
import { WORKER_YIELD_MS } from '../../modules/core/src/host/serve.js';
import { createFakeDevice }
    from '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.js';
import { d3d8FramesProgram } from '../fixtures/d3d8-frames-program.mjs';
import { framesProgram } from '../fixtures/d3d9-frames-program.mjs';
import { glFramesProgram } from '../fixtures/gl-frames-program.mjs';
import { INPUT_CALLS, inputProgram } from '../fixtures/input-program.mjs';
import { threadsProgram } from '../fixtures/threads-program.mjs';
import { directSoundTone } from '../fixtures/tone-program.mjs';
import { heapSites } from '../lib/heap-sites.mjs';
import { MAIN, sampleHeaps } from '../lib/node-heaps.mjs';
import { INTERVAL } from './check-garbage.mjs';

/** Milliseconds a program runs before it is measured: translated, and its JS compiled. */
const SETTLE_MS = 3500;
/** The windows and the length of each. */
const WINDOWS = 3;
const WINDOW_MS = 600;

/** Frames of a program that ends none. */
const ENDLESS = 0x7fffffff;
const DRAWS = 50;

/** A layer's figures. @param {any} app @param {string} name */
const metricsOf = (app, name)=>app.diagnostics().find(
    (/** @type {any} */ layer)=>layer.name === name)?.metrics;
const hostCalls = (/** @type {any} */ app)=>metricsOf(app, 'bridge').calls;
const turns = (/** @type {any} */ app)=>metricsOf(app, 'kernel').turns;
const frames = (/** @type {any} */ app)=>metricsOf(app, 'graphics').worker.received.presented;

/**
 * Each path: its program, what a step of it is, and whether it has executors and a
 * translation worker, or a graphics worker.
 * @type {Record<string, { program: () => Uint8Array, steps: (app: any) => number,
 *     cores?: number, graphics?: boolean }>}
 */
const SCENARIOS = {
    // Two threads on executors, each step a call into the host answered on the engine's.
    threads: { program: ()=>threadsProgram({ rounds: ENDLESS }), steps: hostCalls, cores: 3 },
    // A round of a game's input: both devices read, both clocks.
    input: { program: inputProgram, steps: app=>hostCalls(app) / INPUT_CALLS },
    // A buffer kept full as it plays, the program asleep between: a step is a turn.
    sound: { program: ()=>directSoundTone({ endless: true }), steps: turns },
    gl: { program: ()=>glFramesProgram({ frames: ENDLESS, draws: DRAWS }), steps: frames,
        graphics: true },
    d3d8: { program: ()=>d3d8FramesProgram({ frames: ENDLESS, draws: DRAWS }), steps: frames,
        graphics: true },
    d3d9: { program: ()=>framesProgram({ frames: ENDLESS, draws: DRAWS, queries: 0,
        immediate: true }), steps: frames, graphics: true },
};

/** A thread by what it does. @param {string} name */
const kindOf = name=>(name === MAIN ? 'engine' : name.startsWith('executor') ? 'executor'
    : name.startsWith('fake-graphics-worker') ? 'graphics'
        : name.startsWith('translator') ? 'translator' : name);

const [name, what] = process.argv.slice(2);
const scenario = SCENARIOS[name];
if (!scenario || !['objects', 'numbers'].includes(what))
{
    throw new Error(`garbage-run.mjs ${Object.keys(SCENARIOS).join('|')} objects|numbers`);
}
const heaps = await sampleHeaps({ interval: INTERVAL });
const gpu = createFakeDevice({ workDone: true, quiet: true });
setInterval(()=>gpu.finish(), 1);
// Cellar holds a node thread by a timer of this length while it sleeps, made and cleared at
// every wait: one that stays keeps node's queue of timer lists as it is.
setInterval(()=>{}, 1 << 30);
Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
    createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
const app = await createApp({ executable: scenario.program(), imagePath: 'C:\\step.exe',
    // The loop paced as in the engine's worker (`serve.js`): idle, it sleeps on the page's link.
    onRunMemory: (/** @type {any} */ run, /** @type {() => Promise<void>} */ turn)=>({
        pacing: pagePacing({ macrotask: turn, hidden: ()=>false, yieldMs: WORKER_YIELD_MS,
            inbound: openEngineEnd(placePageLink(run).a, {}, undefined, run).link }) }),
    ...(scenario.cores ? { cpu: { cores: scenario.cores }, cork: { config: { workerUrl:
        new URL('../../modules/cork/src/runtime/translator.worker.js', import.meta.url).href } } }
        : {}),
    device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
        adapter: { vendor: 'fake', architecture: '', description: 'stand-in' },
        ...(scenario.graphics ? { openWorker: graphicsThread({ frames: 'none' }).openWorker }
            : {}) } });
/** Why the program is not running any more, if it is not. */
let ended = '';
app.run({ maxTurns: Infinity }).then((/** @type {number} */ code)=>{
    ended = `it exited ${code}`;
}, (/** @type {Error} */ e)=>{
    ended = e.message;
});
await sleep(SETTLE_MS);

/** @type {Record<string, { steps: number, sites: any[] }[]>} */
const threads = {};
for (let window = 0; window < WINDOWS; window++)
{
    // Counted outside the window: a layer's figures ask the workers for theirs, which make
    // them. The step's rate over the longer time is the window's.
    const from = { steps: scenario.steps(app), at: performance.now() };
    await sleep(50);
    await heaps.begin();
    const began = performance.now();
    await sleep(WINDOW_MS);
    const ms = performance.now() - began;
    const profiles = await heaps.end();
    const steps = (scenario.steps(app) - from.steps) * ms / (performance.now() - from.at);
    if (ended !== '' || !(steps > 0))
    {
        throw new Error(`not measured: ${ended || `${steps} steps in ${ms} ms`}`);
    }
    /** @type {Record<string, any[]>} */
    const sites = {};
    for (const { name: thread, profile } of profiles)
    {
        // The fake GPU, the programs' fixtures and this script are no thread of the engine's.
        const found = heapSites(profile, { interval: INTERVAL, host: false,
            without: /\/fake-device\.js$|\/tools\/(checks|fixtures|lib)\// });
        (sites[kindOf(thread)] ??= []).push(...found.sites.map(one=>{
            const numbers = one.numbers ?? 0;
            const bytes = what === 'numbers' ? numbers : one.bytes - numbers;
            return { site: one.site, bytes, samples: one.samples * bytes / one.bytes };
        }).filter(one=>one.bytes > 0));
    }
    for (const [thread, made] of Object.entries(sites))
    {
        (threads[thread] ??= []).push({ steps, sites: made });
    }
}
console.log(JSON.stringify(threads));
process.exit(0);
