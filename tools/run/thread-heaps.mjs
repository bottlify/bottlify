/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What each thread of the shipped build holds while a program runs: its JavaScript heap after a
 * collection, the bytes of its ArrayBuffers and wasm memories, the source it loaded, and the
 * renderer process's resident memory (Linux). The page is `dist/core.js` as a site serves it,
 * each run a browser of its own.
 *
 *     node tools/run/thread-heaps.mjs <program.exe | bundle-id> [--dist DIR]... [--runs 5]
 *         [--concurrency 2] [--settle 4000] [--real-canvas | --shown-there | --fake-gpu]
 *         [--json] [--snapshots DIR] [--args '...'] [--memory MB] [--js-flags '...']
 *
 * `--js-flags` gives V8 switches of its own, for a ceiling: `--stress-flush-code` lets every idle
 * function's bytecode go at the collection, `--flush-baseline-code` its baseline code too. Other
 * collections more do not: V8 ages nothing in a collection it was told to make.
 *
 * A bundle (`make-btl.mjs`) is played as a site plays it: a game in its level, `--settle` long
 * enough for the level to stand. `--fake-gpu` draws nothing (`lib/fake-gpu.mjs`), where a
 * software card would take the machine.
 *
 * `--snapshots` writes each thread's heap to DIR as well, once its figures are taken, and the
 * list of its scripts beside it: for `read/heap-held.mjs`, `read/heap-by-module.mjs` and
 * `read/heap-code.mjs`.
 *
 * With several `--dist` their runs alternate, so two builds are measured under one load. The
 * program must still be running `--settle` ms after it started. Unless `--real-canvas`, the
 * canvas is a plain texture (`lib/canvas-texture.mjs`): where the browser draws in software a
 * real one loses the device, and the program measured stands still. `--shown-there` is the
 * player's way, the graphics worker with the page's canvas, by the flags SwiftShader shows it
 * with. What the worker's GPU device holds comes from the engine's own ledger, by holder.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { CANVAS_ON_TEXTURE } from '../lib/canvas-texture.mjs';
import { REPO_ROOT, bundleDir, isMain } from '../lib/common.mjs';
import { fakeGpuModule } from '../lib/fake-gpu.mjs';
import { heapSnapshot } from '../lib/profile.mjs';
import { serveStatic } from '../lib/server.mjs';
import { ensureEntry } from './play.mjs';

const MIB = 2 ** 20;
const wait = (/** @type {number} */ ms)=>new Promise(done=>setTimeout(done, ms));

/** @typedef {{ heap: number, buffers: number, source: number }} Held  in MiB, the source in MB */

/** With which SwiftShader shows a canvas and still maps buffers: `frame-shown-where-drawn.md`. */
const SHOWN_THERE = ['--enable-features=Vulkan', '--use-vulkan=swiftshader',
    '--use-angle=swiftshader'];

/**
 * Runs in the page.
 *
 * @param {{ entry: string, bundle: string | null, args: string, memory: number | null,
 *     concurrency: number, fakeGpu: boolean, graphicsWorker: string }} how
 */
async function start({ entry, bundle, args, memory, concurrency, fakeGpu, graphicsWorker }){
    const page = /** @type {any} */ (globalThis);
    const executable = new Uint8Array(await (await fetch(`/program/${entry}`)).arrayBuffer());
    const { createApp } = await import(/** @type {any} */ ('/dist/core.js'));
    const imagePath = `C:\\App\\${bundle ?? 'program.exe'}`;
    const app = await createApp({ executable, canvas: page.document.getElementById('c'),
        imagePath, commandLine: `"${imagePath}" ${args}`, exitNotice: false, concurrency,
        ...bundle ? { bundle: { url: '/program/bundle.btl', id: 'program' } } : {},
        ...memory ? { memorySize: memory * 2 ** 20 } : {},
        ...fakeGpu ? {} : { gpuAdapter: 'software' }, device: { graphicsWorker } });
    page.ended = null;
    app.run({ timeoutMs: 600_000 }).then((/** @type {number} */ code)=>{
        page.ended = `exit ${code}`;
    }, (/** @type {any} */ error)=>{
        page.ended = `failed: ${error?.message ?? error}`;
    });
    // The tables, not `diagnostics()`: only they ask the graphics worker for its figures.
    page.gpuHolds = async()=>(await app.debug.tables())
        .find((/** @type {any} */ one)=>one.name === 'graphics')?.metrics?.worker?.gpuMemory
        ?? null;
    // From the clock every frame's time is written into: `app.frames()` hears of sizes alone.
    page.frames = async()=>{
        const range = await app.frameClock();
        const { openFrameClock } = await import(/** @type {any} */ ('/src/host/frame-clock.js'));
        return range ? openFrameClock(range).read(0, []) : 0;
    };
    page.lost = async()=>(await app.log.recent({ limit: 400 }))
        .filter((/** @type {any} */ record)=>/gpu|loss/.test(record.category))
        .map((/** @type {any} */ record)=>record.text);
}

/**
 * @param {string} dist
 * @param {{ entry: string, bundle: string | null }} program  A file, and its place in the
 *     bundle beside it where it is a bundle's.
 * @param {{ concurrency: number, settle: number, realCanvas: boolean, shownThere: boolean,
 *     fakeGpu: boolean, args: string, memory: number | null, jsFlags: string,
 *     snapshot?: (thread: string) => string }} how  Where a thread's snapshot goes, if any.
 * @returns {Promise<{ threads: [string, Held][], rss: number | null,
 *     frames: number, gpu: any }>}  `gpu`: the worker's own account of its device's memory
 */
async function measure(dist, program,
    { concurrency, settle, realCanvas, shownThere, fakeGpu, args, memory, jsFlags, snapshot })
{
    const scratch = mkdtempSync(join(tmpdir(), 'thread-heaps-'));
    writeFileSync(join(scratch, 'index.html'), '<!doctype html><canvas id="c"></canvas>');
    writeFileSync(join(scratch, 'fake-gpu.js'), fakeGpu ? await fakeGpuModule() : '');
    const server = await serveStatic({ sandboxDir: scratch, srcDir: join(REPO_ROOT, 'modules/core/src'),
        coi: true,
        extra: [{ prefix: '/program/', root: dirname(resolve(program.entry)) },
            { prefix: '/dist/', root: dist }],
        // A worker's module comes before its code, on its first line: a snapshot tells a function
        // by its line. What stands in for the canvas alone comes after.
        script: (path, code)=>(!path.endsWith('worker.js') || !path.startsWith('/dist/') ? code
            : fakeGpu ? `import '/sandbox/fake-gpu.js';${code}`
                : realCanvas || shownThere ? code : code + CANVAS_ON_TEXTURE) });
    const browser = await launchWithGpu({
        extraFlags: ['--use-webgpu-adapter=swiftshader', ...shownThere ? SHOWN_THERE : [],
            ...jsFlags ? [`--js-flags=${jsFlags}`] : []] });
    const cdp = new CdpEndpoint(browser.browserWs);
    try
    {
        await cdp.open();
        const { sessionId } = await openPage(cdp,
            `http://127.0.0.1:${server.port}/sandbox/index.html`);
        /** @param {string} expression */
        const inPage = async expression=>{
            const { result, exceptionDetails } = await cdp.send('Runtime.evaluate',
                { expression, awaitPromise: true, returnByValue: true }, sessionId);
            if (exceptionDetails)
            {
                throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
            }
            return result.value;
        };
        // Reached only now, so that no session slows the start it would then measure.
        await inPage(`(${start})(${JSON.stringify({ entry: basename(program.entry),
            bundle: program.bundle, args, memory, concurrency, fakeGpu,
            graphicsWorker: shownThere ? 'canvas' : 'pixels' })})`);
        await wait(settle);
        /** @type {[string, string][]} */
        const threads = [['page', sessionId]];
        cdp.on('Target.attachedToTarget', (/** @type {any} */ { sessionId: own, targetInfo })=>{
            if (targetInfo.type === 'worker')
            {
                threads.push([targetInfo.url.split('/').pop().replace(/\.worker\.js$/, ''), own]);
            }
        });
        /** @type {Map<string, number>} */
        const source = new Map();
        /** Each thread's scripts by their numbers. @type {Map<string, Record<string, string>>} */
        const scripts = new Map();
        cdp.on('Debugger.scriptParsed', (/** @type {any} */ script, /** @type {string} */ own)=>{
            if (script.scriptLanguage !== 'WebAssembly')
            {
                source.set(own, (source.get(own) ?? 0) + script.length);
                scripts.set(own, { ...scripts.get(own), [script.scriptId]: script.url });
            }
        });
        /** @type {[string, Held][]} */
        const held = [];
        // Each thread's own workers are told of by it, and come to the list's end.
        for (const [name, own] of threads)
        {
            await cdp.send('Target.setAutoAttach', { autoAttach: true, flatten: true,
                waitForDebuggerOnStart: false }, own);
            await cdp.send('HeapProfiler.enable', {}, own);
            await cdp.send('HeapProfiler.collectGarbage', {}, own);
            const { usedSize, backingStorageSize = 0 } = await cdp.send('Runtime.getHeapUsage',
                {}, own);
            await cdp.send('Debugger.enable', {}, own);
            await wait(300);
            held.push([name, { heap: usedSize / MIB, buffers: backingStorageSize / MIB,
                source: (source.get(own) ?? 0) / 1e6 }]);
        }
        const [ended, lost] = await inPage('Promise.all([globalThis.ended, globalThis.lost()])');
        if (ended !== null || lost.length > 0)
        {
            throw new Error(`the program was not at work when it was measured: ${
                ended ?? lost[0]}`);
        }
        // The worker says it with an answer that comes after the first ask.
        await inPage('globalThis.gpuHolds()');
        await wait(500);
        const gpu = await inPage('globalThis.gpuHolds()');
        const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
        const renderers = process.platform !== 'linux' ? [] : processInfo
            .filter((/** @type {any} */ one)=>one.type === 'renderer')
            .map((/** @type {any} */ one)=>Number(/VmRSS:\s+(\d+)/.exec(
                readFileSync(`/proc/${one.id}/status`, 'utf8'))?.[1]) / 1024);
        for (const [at, [name, own]] of snapshot ? threads.entries() : [])
        {
            const path = /** @type {any} */ (snapshot)(`${at}-${name}`);
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path.replace(/\.heapsnapshot$/, '.scripts.json'),
                JSON.stringify(scripts.get(own) ?? {}));
            if (!await heapSnapshot(cdp, own, path, true))
            {
                throw new Error(`no snapshot of the ${name} thread: it went away`);
            }
        }
        return { threads: held, gpu, frames: await inPage('globalThis.frames()'),
            rss: renderers.length === 0 ? null : Math.max(...renderers) };
    }
    finally
    {
        cdp.close();
        await shutdown(browser);
        await server.close();
        rmSync(scratch, { recursive: true });
    }
}

if (isMain(import.meta.url))
{
    const args = process.argv.slice(2);
    /** @param {string} name @returns {string[]} */
    const all = name=>args.flatMap((one, at)=>(one === name ? [args[at + 1]] : []));
    const number = (/** @type {string} */ name, /** @type {number} */ fallback)=>
        Number(all(name)[0] ?? fallback);
    const named = args[0];
    if (!named || named.startsWith('--'))
    {
        console.error('usage: node tools/run/thread-heaps.mjs <program.exe | bundle-id>'
            + ' [--dist DIR]...');
        process.exit(1);
    }
    const isFile = named.toLowerCase().endsWith('.exe');
    const program = { entry: isFile ? named : await ensureEntry(bundleDir(named)),
        bundle: isFile ? null : JSON.parse(readFileSync(join(bundleDir(named),
            'manifest.json'), 'utf8')).entry.replaceAll('/', '\\') };
    const dists = all('--dist').length > 0 ? all('--dist')
        : [join(REPO_ROOT, 'modules/core/dist')];
    /** Every run's figure, by build, thread and what is measured. @type {Map<string, number[]>} */
    const figures = new Map();
    /** @param {string} key @param {number} value */
    const note = (key, value)=>figures.set(key, [...figures.get(key) ?? [], value]);
    const [snapshots] = all('--snapshots');
    for (let run = 0; run < number('--runs', 5); run++)
    {
        for (const dist of dists)
        {
            const { threads, rss, frames, gpu } = await measure(resolve(dist), program, {
                concurrency: number('--concurrency', 2), settle: number('--settle', 4000),
                realCanvas: args.includes('--real-canvas'),
                shownThere: args.includes('--shown-there'),
                fakeGpu: args.includes('--fake-gpu'),
                args: all('--args')[0] ?? '', memory: number('--memory', 0) || null,
                jsFlags: all('--js-flags')[0] ?? '',
                snapshot: snapshots === undefined ? undefined : thread=>join(snapshots,
                    `${dists.indexOf(dist)}-${run}-${thread}.heapsnapshot`) });
            for (const [holder, { count, bytes }] of Object.entries(gpu?.holders ?? {}))
            {
                note(`${dist}\tgraphics\tGPU ${holder} MiB`, bytes / MIB);
                note(`${dist}\tgraphics\tGPU ${holder} objects`, count);
            }
            for (const [name, held] of threads)
            {
                note(`${dist}\t${name}\theap MiB`, held.heap);
                note(`${dist}\t${name}\tbuffers MiB`, held.buffers);
                note(`${dist}\t${name}\tsource MB`, held.source);
            }
            note(`${dist}\tpage\tframes shown`, frames);
            if (rss !== null)
            {
                note(`${dist}\trenderer\tRSS MiB`, rss);
            }
        }
    }
    const rows = [...figures].map(([key, values])=>{
        const [dist, thread, what] = key.split('\t');
        const sorted = [...values].sort((a, b)=>a - b);
        return { dist, thread, what, median: sorted[sorted.length >> 1], low: sorted[0],
            high: sorted[sorted.length - 1], values };
    });
    if (args.includes('--json'))
    {
        console.log(JSON.stringify(rows));
    }
    else
    {
        for (const { dist, thread, what, median, low, high, values } of rows)
        {
            console.log(`${dist}  ${thread}  ${what} ${median.toFixed(2)} [${low.toFixed(2)}-${
                high.toFixed(2)}] of ${values.length}`);
        }
    }
}
