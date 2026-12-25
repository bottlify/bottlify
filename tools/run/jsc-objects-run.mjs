/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The part of `jsc-objects.mjs` that Bun runs, its collections off: a program that never ends
 * until it is settled, then what the main thread's heap was given over a time, by kind as Bun
 * counts it and by place as the counters put into the source do. It ends with a line of JSON.
 *
 *     bun tools/run/jsc-objects-run.mjs ROOT PROGRAM SETTLE SECONDS
 */

import { heapStats } from 'bun:jsc';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { countedPlaces } from '../lib/jsc-places.mjs';

const [root, name, settle, seconds] = process.argv.slice(2);
const counters = new Float64Array(1 << 20);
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
const { createFakeDevice } = await import(`${root}/modules/core/src/layers/graphics/webgpu/`
    + 'internal/fake-device.fixture.js');
const program = ENDLESS[name];
const gpu = createFakeDevice({ workDone: true, quiet: true, empty: true });
setInterval(()=>gpu.finish(), 1);
Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
    createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
const app = await createApp({ executable: program.program(), imagePath: 'C:\\step.exe',
    ...program.windows ? { windows: program.windows } : {},
    device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
        adapter: { vendor: 'fake', architecture: '', description: 'stand-in' } } });
let ended = '';
app.run({ maxTurns: Infinity }).then((/** @type {number} */ code)=>{
    ended = `it exited ${code}`;
}, (/** @type {Error} */ e)=>{
    ended = e.message;
});
await sleep(Number(settle) * 1000);
/** The program's steps so far: its calls into the host, its turns, the frames it showed. */
const steps = ()=>{
    const of = (/** @type {string} */ layer)=>app.debug.tables().find(
        (/** @type {any} */ one)=>one.name === layer)?.metrics;
    return { calls: of('bridge').calls, turns: of('kernel').turns,
        frames: of('graphics')?.presenter?.presents ?? 0 };
};
const from = { steps: steps(), counters: counters.slice(), made: heapStats().objectTypeCounts };
await sleep(Number(seconds) * 1000);
const made = heapStats().objectTypeCounts;
const now = counters.slice();
const to = steps();
if (ended !== '')
{
    console.error(ended);
    process.exit(1);
}
console.log(JSON.stringify({
    calls: to.calls - from.steps.calls, turns: to.turns - from.steps.turns,
    frames: to.frames - from.steps.frames,
    made: Object.fromEntries(Object.entries(made).map(([kind, count])=>
        [kind, count - (from.made[kind] ?? 0)])),
    places: places.map(({ counter, ...place })=>
        ({ ...place, count: now[counter] - from.counters[counter] })).filter(one=>one.count > 0),
}));
process.exit(0);
