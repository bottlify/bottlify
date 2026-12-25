/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The part of `jsc-objects.mjs` that Bun runs, its collections off: a program that never ends
 * until it is settled, or a load whole, then what the main thread's heap was given over it, by
 * kind as Bun counts it and by place as the counters put into the source do. It ends with a line
 * of JSON.
 *
 *     bun tools/run/jsc-objects-run.mjs ROOT PROGRAM SETTLE SECONDS
 */

import { heapStats } from 'bun:jsc';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { FEATURES, bundledRun } from '../lib/bundled-run.mjs';
import { countLists, countedPlaces } from '../lib/jsc-places.mjs';

const [root, name, settle, seconds, args = ''] = process.argv.slice(2);
const counters = countLists(new Float64Array(1 << 20));
/** @type {any} */ (globalThis).jscPlaces = counters;
let given = 0;
/** @type {(import('../lib/jsc-places.mjs').Place & { file: string })[]} */
const places = [];
/** @type {any} */ (globalThis).Bun.plugin({ name: 'places', setup(/** @type {any} */ build){
    build.onLoad({ filter: /\/(modules\/(core|cork)|cellar[^/]*)\/src\/.*\.js$/ },
        (/** @type {{ path: string }} */ { path })=>{
            const { code, places: found } = countedPlaces(readFileSync(path, 'utf8'),
                { counters: 'globalThis.jscPlaces', next: ()=>given++ });
            const file = path.replace(/^.*\/(modules\/|cellar)/, '$1');
            places.push(...found.map(place=>({ ...place, file })));
            return { loader: 'js', contents: code };
        });
} });
await import(`${root}/modules/cork/src/testing/workspace.preload.js`);
const { createApp } = await import(`${root}/modules/core/src/app.js`);
const { ENDLESS } = await import(`${root}/tools/lib/endless-programs.mjs`);
const { countedBundle, patterned } = await import(`${root}/tools/fixtures/file-programs.mjs`);
const { FILES, loadProgram } = await import(`${root}/tools/fixtures/load-program.mjs`);
/** Megabytes a load reads: its steps. */
const MEGABYTES = 16;
const { createFakeDevice } = await import(`${root}/modules/core/src/layers/graphics/webgpu/`
    + 'internal/fake-device.fixture.js');
const loads = name === 'unpack';
/** A program from a file, whole: its run is the step. */
const own = name.endsWith('.exe');
/** A bundle's: from its start on, its translator and its card's worker threads of their own. */
const bundle = name.startsWith('bundle:') ? await bundledRun(name.slice(7), args) : null;
const program = bundle ? null : own ? { program: ()=>new Uint8Array(readFileSync(name)) }
    : loads ? { program: ()=>loadProgram({ megabytes: MEGABYTES }) } : ENDLESS[name];
const files = loads ? await countedBundle({ [FILES.level]: patterned(MEGABYTES << 20),
    [FILES.textures]: patterned(MEGABYTES << 20) }, { local: false, store: false }) : null;
const gpu = createFakeDevice({ workDone: true, quiet: true, empty: true });
setInterval(()=>gpu.finish(), 1);
Object.assign(gpu.device, { queue: gpu.queue, features: new Set(bundle ? FEATURES : []),
    createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
const { graphicsThread } = await import(`${root}/modules/core/src/host/graphics-thread.fixture.js`);
const app = await createApp({ ...bundle ? { ...bundle, cork: { config: {
    workerUrl: `file://${root}/modules/cork/src/runtime/translator.worker.js` } } }
    : { executable: program.program(), imagePath: 'C:\\step.exe',
        commandLine: `C:\\step.exe ${args}`,
        ...program.windows ? { windows: program.windows } : {} },
...files ? { bundle: files.bundle } : {},
device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
    adapter: { vendor: 'fake', architecture: '', description: 'stand-in' },
    ...bundle ? { openWorker: graphicsThread({ frames: 'none' }, undefined,
        { features: FEATURES, empty: true }).openWorker } : {} } });
let ended = '';
/** Whether it is measured from its start to its end, not once settled. */
const whole = loads || own;
const run = ()=>app.run({ maxTurns: Infinity }).then((/** @type {number} */ code)=>{
    ended = whole && code === 0 ? '' : `it exited ${code}`;
}, (/** @type {Error} */ e)=>{
    ended = e.message;
});
if (!whole)
{
    void run();
    await sleep(Number(settle) * 1000);
}
/** The program's steps so far: its calls into the host, its turns, the frames it showed. */
const steps = ()=>{
    const of = (/** @type {string} */ layer)=>app.debug.tables().find(
        (/** @type {any} */ one)=>one.name === layer)?.metrics;
    return { calls: of('bridge').calls, turns: of('kernel').turns,
        frames: of('graphics')?.presenter?.presents ?? 0 };
};
/** The heap's blocks, what lies outside it taken off: with no collection they only grow. */
const held = ()=>{
    const { heapCapacity, extraMemorySize, objectTypeCounts } = heapStats();
    return { bytes: heapCapacity - extraMemorySize, beside: extraMemorySize,
        kinds: objectTypeCounts };
};
const from = { steps: steps(), counters: counters.slice(), made: held(), at: performance.now() };
await (whole ? run() : sleep(Number(seconds) * 1000));
const took = (performance.now() - from.at) / 1000;
const made = held();
const now = counters.slice();
const to = steps();
if (ended !== '')
{
    console.error(ended);
    process.exit(1);
}
console.log(JSON.stringify({
    calls: to.calls - from.steps.calls, turns: to.turns - from.steps.turns,
    frames: to.frames - from.steps.frames, megabytes: loads ? MEGABYTES : 0, runs: own ? 1 : 0,
    seconds: took,
    bytes: made.bytes - from.made.bytes, beside: made.beside - from.made.beside,
    made: Object.fromEntries(Object.entries(made.kinds).map(([kind, count])=>
        [kind, count - (from.made.kinds[kind] ?? 0)])),
    places: places.map(({ counter, ...place })=>
        ({ ...place, count: now[counter] - from.counters[counter] })).filter(one=>one.count > 0),
}));
await files?.cleanup();
process.exit(0);
