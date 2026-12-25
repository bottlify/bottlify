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
import { createApp } from '../../modules/core/src/app.js';
import { enginePacing } from '../../modules/core/src/host/engine-pacing.js';
import { graphicsThread } from '../../modules/core/src/host/graphics-thread.fixture.js';
import { openEngineEnd, placePageLink } from '../../modules/core/src/host/page-link.js';
import { createFakeDevice }
    from '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js';
import { FILE_CALLS } from '../fixtures/file-rounds-program.mjs';
import { LOAD_CALLS } from '../fixtures/load-rounds-program.mjs';
import { INPUT_CALLS } from '../fixtures/input-program.mjs';
import { RATE } from '../fixtures/tone-program.mjs';
import { ENDLESS } from '../lib/endless-programs.mjs';
import { listen } from '../lib/audio-thread.mjs';
import { heapSites } from '../lib/heap-sites.mjs';
import { MAIN, sampleHeaps } from '../lib/node-heaps.mjs';
import { INTERVAL, WINDOWS, seesWhatItMade } from './check-garbage.mjs';

/** Milliseconds a program runs before it is measured: translated, and its JS compiled. */
const SETTLE_MS = 3500;
/** The length of a window, of a run not asked for longer ones. */
const WINDOW_MS = 600;

/** A layer's figures. @param {any} app @param {string} name */
const metricsOf = (app, name)=>app.debug.tables().find(
    (/** @type {any} */ layer)=>layer.name === name)?.metrics;
const hostCalls = (/** @type {any} */ app)=>metricsOf(app, 'bridge').calls;
const turns = (/** @type {any} */ app)=>metricsOf(app, 'kernel').turns;
const frames = (/** @type {any} */ app)=>metricsOf(app, 'graphics').worker.received.presented;

/** Presents of the screen this thread composed. */
const pictures = (/** @type {any} */ app)=>metricsOf(app, 'graphics').presenter.presents;

/**
 * What a step of each program is: a call into the host, a round of input, a piece of a file
 * read and written, a turn that ran something, a frame shown.
 * @type {Record<string, (app: any) => number>}
 */
const STEPS = { threads: hostCalls, input: app=>hostCalls(app) / INPUT_CALLS,
    files: app=>hostCalls(app) / FILE_CALLS, load: app=>hostCalls(app) / LOAD_CALLS, sound: turns,
    'sound-heard': turns, 'sound-voices': turns, 'sound-waves': turns, play: turns,
    'sound-stream': turns, gdi: pictures, 'gdi-depths': pictures, ddraw: pictures, d3d7: pictures,
    gl: frames, 'gl-lists': frames, d3d8: frames, d3d9: frames, 'gl-high': frames,
    'd3d8-high': frames, 'd3d9-high': frames, d3d11: frames };

/** A thread by what it does. @param {string} name */
const kindOf = name=>(name === MAIN ? 'engine' : name.startsWith('executor') ? 'executor'
    : name.startsWith('fake-graphics-worker') ? 'graphics'
        : name.startsWith('translator') ? 'translator' : name);

const [name, what, longer = '1'] = process.argv.slice(2);
const scenario = ENDLESS[name];
if (!scenario || !['objects', 'numbers'].includes(what)
    || !(Number(longer) >= 1))
{
    throw new Error(`garbage-run.mjs ${Object.keys(STEPS).join('|')} objects|numbers`
        + ' [times longer]');
}
const heaps = await sampleHeaps({ interval: INTERVAL });
const gpu = createFakeDevice({ workDone: true, quiet: true });
setInterval(()=>gpu.finish(), 1);
// Cellar holds a node thread by a timer of this length while it sleeps, made and cleared at
// every wait: one that stays keeps node's queue of timer lists as it is.
setInterval(()=>{}, 1 << 30);
// Garbage made on purpose, which every window has to find under its maker's name.
const known = { made: 0, last: /** @type {any} */ (null) };
/** @param {number} n */
function knownGarbage(n){
    known.last = { n, next: n + 1, twice: n * 2, thrice: n * 3 };
}
setInterval(()=>{
    for (let n = 0; n < 512; n++)
    {
        knownGarbage(n);
        known.made++;
    }
}, 1);
Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
    createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
/** The waits of the engine's loop: how many a step has is the machine's, not the code's. */
let waits = 0;
/** @type {NonNullable<import('../../modules/core/src/app-options.js').AppOptions['onRunMemory']>} */
const paced = (run, turn)=>{
    const options = enginePacing({ run, turn, threaded: true, hidden: ()=>false,
        link: openEngineEnd(placePageLink(run).a, {}, undefined, run).link });
    const pacing = /** @type {any} */ (options.pacing);
    const wait = pacing.wait;
    pacing.wait = (/** @type {any} */ until)=>{
        waits++;
        return wait(until);
    };
    return options;
};
const app = await createApp({ executable: scenario.program(), imagePath: 'C:\\step.exe',
    onRunMemory: paced,
    ...(scenario.windows ? { windows: /** @type {any} */ (scenario.windows) } : {}),
    ...(scenario.heard ? { audio: { drained: true, sampleRate: RATE } } : {}),
    ...(scenario.cores ? { cpu: { cores: scenario.cores,
        // One not needed is closed after some 30 s, which the longest windows live to see.
        executorNeed: { closeAfter: Infinity } }, cork: { config: { workerUrl:
        new URL('../../modules/cork/src/runtime/translator.worker.js', import.meta.url).href } } }
        : {}),
    device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
        adapter: { vendor: 'fake', architecture: '', description: 'stand-in' },
        ...(scenario.graphics ? { openWorker: graphicsThread({ frames: 'none' }).openWorker }
            : {}) } });
if (scenario.heard)
{
    await listen(app.soundOutput(), { rate: RATE, burst: 8 });
}
/** Why the program is not running any more, if it is not. */
let ended = '';
app.run({ maxTurns: Infinity }).then((/** @type {number} */ code)=>{
    ended = `it exited ${code}`;
}, (/** @type {Error} */ e)=>{
    ended = e.message;
});
await sleep(scenario.settle ?? SETTLE_MS);

/** @type {Record<string, { steps: number, waits?: number, sites: any[] }[]>} */
const threads = {};
for (let window = 0; window < WINDOWS; window++)
{
    // Counted outside the window: a layer's figures ask the workers for theirs, which make
    // them. The step's rate over the longer time is the window's.
    const from = { steps: STEPS[name](app), waits, at: performance.now() };
    await sleep(50);
    const madeBefore = known.made;
    await heaps.begin();
    const began = performance.now();
    await sleep(WINDOW_MS * Number(longer));
    const ms = performance.now() - began;
    const madeHere = known.made - madeBefore;
    const profiles = await heaps.end().catch(error=>{
        // The threads end with the program: why it did says more than that they have.
        throw ended === '' ? error : new Error(`not measured: ${ended}`, { cause: error });
    });
    if (what === 'objects')
    {
        const { profile } = /** @type {any} */ (profiles.find(({ name: at })=>at === MAIN));
        const seen = heapSites(profile, { interval: INTERVAL }).sites
            .filter(({ site })=>/^knownGarbage .*garbage-run\.mjs:/.test(site))
            .reduce((sum, { bytes })=>sum + bytes, 0);
        if (!seesWhatItMade(seen, madeHere))
        {
            throw new Error(`not measured: ${madeHere} objects made on purpose read as ${
                seen} bytes of their maker's`);
        }
    }
    const share = ms / (performance.now() - from.at);
    const steps = (STEPS[name](app) - from.steps) * share;
    const waited = (waits - from.waits) * share / steps;
    if (ended !== '' || !(steps > 0))
    {
        throw new Error(`not measured: ${ended || `${steps} steps in ${ms} ms`}`);
    }
    /** @type {Record<string, any[]>} */
    const sites = {};
    for (const { name: thread, profile } of profiles)
    {
        // The fake GPU, the programs' fixtures, the audio thread's bundler and this script are no
        // thread of the engine's.
        const found = heapSites(profile, { interval: INTERVAL, host: false,
            without: /\/fake-device(\.fixture)?\.js$|\/tools\/(checks|fixtures|lib)\/|\/node_modules\/esbuild\// });
        (sites[kindOf(thread)] ??= []).push(...found.sites.map(one=>{
            const numbers = one.numbers ?? 0;
            const bytes = what === 'numbers' ? numbers : one.bytes - numbers;
            return { site: one.site, bytes, samples: one.samples * bytes / one.bytes };
        }).filter(one=>one.bytes > 0));
    }
    for (const [thread, made] of Object.entries(sites))
    {
        (threads[thread] ??= []).push({ steps, sites: made,
            ...thread === 'engine' ? { waits: waited } : {} });
    }
}
console.log(JSON.stringify(threads));
process.exit(0);
