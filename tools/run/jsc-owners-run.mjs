/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The part of `jsc-owners.mjs` that Bun runs: a bottle to its place, then the readings, each a
 * line of JSON after Bun's own dump of malloc.
 *
 *     bun tools/run/jsc-owners-run.mjs JSON
 */

import { fullGC, heapStats } from 'bun:jsc';
import { readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { bundleDir } from '../lib/common.mjs';
import { fileFetcher, openBundle } from '../lib/btl.mjs';
import { placementOf } from '../../modules/installer/src/index.js';

const asked = JSON.parse(process.argv[2]);
/** Every shared memory made here, the run's among them. @type {WebAssembly.Memory[]} */
const memories = [];
WebAssembly.Memory = new Proxy(WebAssembly.Memory, { construct(target, args, newTarget){
    const memory = Reflect.construct(target, args, newTarget);
    if (args[0].shared)
    {
        memories.push(memory);
    }
    return memory;
} });
const core = `${asked.root}/modules/core/src`;
await import(`${asked.root}/modules/cork/src/testing/workspace.preload.js`);
const { createApp } = await import(`${core}/app.js`);
const { graphicsThread } = await import(`${core}/host/graphics-thread.fixture.js`);
const { createFakeDevice }
    = await import(`${core}/layers/graphics/webgpu/internal/fake-device.fixture.js`);

/** This process's resident bytes: all, its machine code, and the bottle's by its address. */
function pages(/** @type {number} */ bottleBytes){
    const at = { rss: 0, code: 0, bottle: 0, malloc: 0 };
    /** @type {{ end: number, size: number, rss: number }[]} */
    const runs = [];
    let kind = '';
    for (const line of readFileSync('/proc/self/smaps', 'utf8').split('\n'))
    {
        const map = /^([0-9a-f]+)-([0-9a-f]+) (\S+) \S+ \S+ (\d+)/.exec(line);
        if (map)
        {
            const [from, end] = [parseInt(map[1], 16), parseInt(map[2], 16)];
            kind = map[4] !== '0' ? 'file' : map[3][2] === 'x' ? 'code' : 'data';
            if (kind === 'data')
            {
                runs.push({ end, size: end - from, rss: 0 });
            }
        }
        else if (line.startsWith('Rss:'))
        {
            const bytes = Number(line.split(/\s+/)[1]) * 1024;
            at.rss += bytes;
            at.code += kind === 'code' ? bytes : 0;
            if (kind === 'data')
            {
                /** @type {{ rss: number }} */ (runs.at(-1)).rss = bytes;
            }
        }
    }
    // The bottle is the one mapping of its length.
    const bottle = runs.find(({ size })=>size === bottleBytes);
    if (bottle === undefined)
    {
        throw new Error(`no mapping of the bottle's ${bottleBytes} bytes`);
    }
    at.bottle = bottle.rss;
    at.malloc = runs.reduce((sum, { rss })=>sum + rss, 0) - bottle.rss;
    return at;
}

const directory = bundleDir(asked.bundle);
const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
const reader = await openBundle(join(directory, 'bundle.btl'));
const executable = new Uint8Array(await reader.read(manifest.entry));
await reader.close();
const file = await open(join(directory, 'bundle.btl'), 'r');
const placement = placementOf(manifest);
const features = ['texture-compression-bc'];
const gpu = createFakeDevice({ workDone: true, quiet: true, empty: true });
setInterval(()=>gpu.finish(), 1);
Object.assign(gpu.device, { queue: gpu.queue, features: new Set(features),
    createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });

const from = performance.now();
const app = await createApp({ executable, imagePath: placement.imagePath,
    windows: manifest.windows, unattended: true, memorySize: asked.memory * 1048576,
    commandLine: `"${placement.imagePath}" ${asked.args}`,
    bundle: { fetch: fileFetcher(file), store: null, prefetch: false, prefix: placement.prefix },
    ...asked.executors > 1 ? { cpu: { cores: asked.executors } } : {},
    cork: { config: asked.cork }, graphics: { compressedTextures: true },
    device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
        adapter: { vendor: 'fake', architecture: '', description: 'stand-in' },
        ...asked.worker ? { openWorker: graphicsThread({ frames: 'none' }, undefined,
            { features, empty: true }).openWorker } : {} } });
let ended = '';
app.run({ maxTurns: Infinity }).then((/** @type {number} */ code)=>{
    ended = `it exited ${code}`;
}, (/** @type {Error} */ e)=>{
    ended = e.message;
});
/** @param {any[]} tables @param {string} name */
const metricsOf = (tables, name)=>tables.find(table=>table.name === name).metrics;
// One layer's table, twice a second: all of them make half a megabyte of garbage an ask, and
// asked at each 50 ms were half of what this tool found.
const calls = ()=>metricsOf(app.diagnostics('bridge'), 'bridge').calls;
while (calls() < asked.calls)
{
    if (ended !== '' || performance.now() - from > asked.minutes * 60_000)
    {
        console.error(`stopped at ${calls()} calls, before ${asked.calls}: ${
            ended || 'time is up'}`);
        process.exit(1);
    }
    await sleep(500);
}
app.pause();
await sleep(1000);
const seconds = Math.round((performance.now() - from) / 1000);

/** Collected until a module's finalizer had its turn. */
async function collect(){
    for (let round = 0; round < 8; round++)
    {
        fullGC();
        await sleep(200);
    }
}
/** @param {string} name */
function read(name){
    const { cork, executors = [] } = metricsOf(app.debug.tables(), 'cpu');
    const { heapSize, heapCapacity, extraMemorySize: extra } = heapStats();
    const all = [cork, ...executors.map((/** @type {any} */ one)=>one?.cork).filter(Boolean)];
    const sum = (/** @type {(one: any) => number} */ of)=>all.reduce((n, one)=>n + of(one), 0);
    // The longest is the bottle's, as long as it has grown to.
    const bottle = Math.max(...memories.map(({ buffer })=>buffer.byteLength));
    /** @type {any} */ (globalThis).Bun.unsafe.mimallocDump();
    // Where Bun dumps, so a reading comes after its dump.
    console.error(`reading ${JSON.stringify({ name, calls: calls(), seconds, ...pages(bottle),
        heap: { live: heapSize - extra, held: heapCapacity - extra, extra },
        wasm: { modules: sum(one=>one.heldModules), held: sum(one=>one.heldBytes),
            alive: cork.moduleLives.bytes - cork.moduleLives.bytesCollected } })}`);
}
read('as it stopped');
await collect();
read('collected');
app.debug.letGoModules();
await collect();
read('its modules let go of');
process.exit(0);
