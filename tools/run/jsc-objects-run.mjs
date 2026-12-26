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
 *     bun tools/run/jsc-objects-run.mjs ROOT PROGRAM SETTLE SECONDS ARGS [BUNDLE]
 */

import { heapStats } from 'bun:jsc';
import { readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { bundleDir } from '../lib/common.mjs';
import { fileFetcher, openBundle } from '../lib/btl.mjs';
import { countLists, countedPlaces } from '../lib/jsc-places.mjs';
import { placementOf } from '../../modules/installer/src/index.js';
// The load and the stand-in GPU are this tree's whatever the root's: what they make is the same
// under both sides of a comparison.
import { createFakeDevice }
    from '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js';
import { FILES, loadProgram } from '../fixtures/load-program.mjs';

const [root, name, settle, seconds, args = '', told = '{}'] = process.argv.slice(2);
/** A bottle's: its memory in MB, and the file that says, once so long, that it is settled. Of a
 * load: the megabytes it reads, and `bare`, no counter put into the source (`--slope`).
 * @type {{ memory?: number, after?: string, bytes?: number, minutes?: number,
 *     megabytes?: number, bare?: boolean }} */
const bottle = JSON.parse(told);
const isBottle = bottle.memory !== undefined;
const counters = countLists(new Float64Array(1 << 20));
/** @type {any} */ (globalThis).jscPlaces = counters;
let given = 0;
/** @type {(import('../lib/jsc-places.mjs').Place & { file: string })[]} */
const places = [];
bottle.bare || /** @type {any} */ (globalThis).Bun.plugin({ name: 'places', setup(/** @type {any} */ build){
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
/** Megabytes a load reads: its steps. */
const MEGABYTES = bottle.megabytes ?? 16;
const loads = name === 'unpack';
/** A program from a file, whole: its run is the step. */
const own = name.endsWith('.exe');
/** What a bottle is started with, as `jsc-owners-run.mjs` starts one. */
async function mounted(){
    const directory = bundleDir(name);
    const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
    const reader = await openBundle(join(directory, 'bundle.btl'));
    const executable = new Uint8Array(await reader.read(manifest.entry));
    await reader.close();
    const { imagePath, prefix } = placementOf(manifest);
    return { executable, imagePath, windows: manifest.windows, unattended: true,
        memorySize: /** @type {number} */ (bottle.memory) * 1048576,
        commandLine: `"${imagePath}" ${args}`,
        bundle: { fetch: fileFetcher(await open(join(directory, 'bundle.btl'), 'r')),
            store: null, prefetch: false, prefix } };
}
const program = isBottle ? {} : own ? { program: ()=>new Uint8Array(readFileSync(name)) }
    : loads ? { program: ()=>loadProgram({ megabytes: MEGABYTES }) } : ENDLESS[name];
const files = loads ? await countedBundle({ [FILES.level]: patterned(MEGABYTES << 20),
    [FILES.textures]: patterned(MEGABYTES << 20) }, { local: false, store: false }) : null;
const gpu = createFakeDevice({ workDone: true, quiet: true, empty: true });
setInterval(()=>gpu.finish(), 1);
Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
    createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
const app = await createApp({ ...isBottle ? await mounted() : {
    executable: program.program(), imagePath: 'C:\\step.exe', commandLine: `C:\\step.exe ${args}`,
    ...program.windows ? { windows: program.windows } : {},
    ...files ? { bundle: files.bundle } : {} },
device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
    adapter: { vendor: 'fake', architecture: '', description: 'stand-in' } } });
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
    if (bottle.after)
    {
        await reached(bottle.after, bottle.bytes ?? 1, bottle.minutes ?? 10);
    }
    await sleep(Number(settle) * 1000);
}
/** Once a file of the program's is so long. @param {string} path @param {number} bytes
 * @param {number} minutes  the longest wait */
async function reached(path, bytes, minutes){
    const cut = path.lastIndexOf('\\');
    const [folder, file] = [path.slice(0, cut), path.slice(cut + 1).toLowerCase()];
    const until = performance.now() + minutes * 60_000;
    /** @returns {Promise<number>} */
    const length = async()=>(await app.files.list(folder)).find((/** @type {any} */ one)=>
        one.name.toLowerCase() === file)?.size ?? 0;
    for (let size = 0; size < bytes; size = await length().catch(()=>0))
    {
        if (ended !== '' || performance.now() > until)
        {
            console.error(`${path} is ${size} bytes, not ${bytes}: ${ended || 'time is up'}`);
            process.exit(1);
        }
        await sleep(1000);
    }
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
    return { bytes: heapCapacity - extraMemorySize, kinds: objectTypeCounts };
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
    bytes: made.bytes - from.made.bytes,
    made: Object.fromEntries(Object.entries(made.kinds).map(([kind, count])=>
        [kind, count - (from.made.kinds[kind] ?? 0)])),
    places: places.map(({ counter, ...place })=>
        ({ ...place, count: now[counter] - from.counters[counter] })).filter(one=>one.count > 0),
}));
await files?.cleanup();
process.exit(0);
