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
 *     node tools/run/thread-heaps.mjs <program.exe> [--dist DIR]... [--runs 5]
 *         [--concurrency 2] [--settle 4000] [--real-canvas] [--shown-there] [--snapshots DIR]
 *         [--json]
 *
 * With several `--dist` their runs alternate, so two builds are measured under one load. The
 * program must still be running `--settle` ms after it started. Unless `--real-canvas`, the
 * canvas is a plain texture (`lib/canvas-texture.mjs`): where the browser draws in software a
 * real one loses the device, and the program measured stands still. `--shown-there` is the
 * player's way, the graphics worker with the page's canvas, by the flags SwiftShader shows it
 * with. What the worker's GPU device holds comes from the engine's own ledger, by holder;
 * `--snapshots` leaves each thread's heap for `read/heap-held.mjs` and `read/heap-by-module.mjs`.
 */

import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { CANVAS_ON_TEXTURE } from '../lib/canvas-texture.mjs';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

const MIB = 2 ** 20;
const TYPES = /** @type {Record<string, string>} */ ({ js: 'text/javascript',
    wasm: 'application/wasm', json: 'application/json' });
const wait = (/** @type {number} */ ms)=>new Promise(done=>setTimeout(done, ms));

/** @typedef {{ heap: number, buffers: number, source: number }} Held  in MiB, the source in MB */

/** With which SwiftShader shows a canvas and still maps buffers: `frame-shown-where-drawn.md`. */
const SHOWN_THERE = ['--enable-features=Vulkan', '--use-vulkan=swiftshader',
    '--use-angle=swiftshader'];

/** Runs in the page. @param {number} concurrency @param {string} graphicsWorker */
async function start(concurrency, graphicsWorker){
    const page = /** @type {any} */ (globalThis);
    const executable = new Uint8Array(await (await fetch('/program')).arrayBuffer());
    const { createApp } = await import(/** @type {any} */ ('/core.js'));
    const app = await createApp({ executable, canvas: page.document.getElementById('c'),
        exitNotice: false, concurrency, gpuAdapter: 'software',
        device: { graphicsWorker } });
    page.ended = null;
    app.run({ timeoutMs: 600_000 }).then((/** @type {number} */ code)=>{
        page.ended = `exit ${code}`;
    }, (/** @type {any} */ error)=>{
        page.ended = `failed: ${error?.message ?? error}`;
    });
    page.gpuHolds = async()=>(await app.diagnostics())
        .find((/** @type {any} */ one)=>one.name === 'graphics')?.metrics?.worker?.gpuMemory
        ?? null;
    page.lost = async()=>(await app.log.recent({ limit: 400 }))
        .filter((/** @type {any} */ record)=>/gpu|loss/.test(record.category))
        .map((/** @type {any} */ record)=>record.text);
}

/**
 * @param {string} dist @param {string} program
 * @param {{ concurrency: number, settle: number, realCanvas: boolean, shownThere: boolean,
 *     snapshots: string | null }} how
 * @returns {Promise<{ threads: [string, Held][], rss: number | null, gpu: any }>}
 */
async function measure(dist, program, { concurrency, settle, realCanvas, shownThere,
    snapshots })
{
    const server = createServer((request, response)=>{
        const path = new URL(request.url ?? '/', 'http://localhost').pathname;
        const headers = { 'cross-origin-opener-policy': 'same-origin',
            'cross-origin-embedder-policy': 'require-corp' };
        try
        {
            const body = path === '/' ? Buffer.from('<!doctype html><canvas id="c"></canvas>')
                : readFileSync(path === '/program' ? program : join(dist, path));
            response.writeHead(200, { ...headers, 'content-type': path === '/' ? 'text/html'
                : TYPES[path.split('.').pop() ?? ''] ?? 'application/octet-stream' });
            response.end(!realCanvas && !shownThere && path.endsWith('worker.js')
                ? Buffer.concat([body, Buffer.from(CANVAS_ON_TEXTURE)]) : body);
        }
        catch {
            response.writeHead(404, headers).end();
        }
    });
    await new Promise(listening=>server.listen(0, '127.0.0.1', ()=>listening(null)));
    const browser = await launchWithGpu({
        extraFlags: ['--use-webgpu-adapter=swiftshader', ...shownThere ? SHOWN_THERE : []] });
    const cdp = new CdpEndpoint(browser.browserWs);
    try
    {
        await cdp.open();
        const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
        const { sessionId } = await openPage(cdp, `http://127.0.0.1:${port}/`);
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
        await inPage(`(${start})(${concurrency}, '${shownThere ? 'canvas' : 'pixels'}')`);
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
            source.set(own, (source.get(own) ?? 0) + script.length);
            scripts.set(own, { ...scripts.get(own), [script.scriptId]: script.url });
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
            if (snapshots)
            {
                /** @type {string[]} */
                const chunks = [];
                const off = cdp.on('HeapProfiler.addHeapSnapshotChunk',
                    (/** @type {any} */ { chunk }, /** @type {string | undefined} */ from)=>{
                        if (from === own)
                        {
                            chunks.push(chunk);
                        }
                    });
                await cdp.send('HeapProfiler.takeHeapSnapshot', {}, own);
                off();
                mkdirSync(snapshots, { recursive: true });
                writeFileSync(join(snapshots, `${name}.heapsnapshot`), chunks.join(''));
                writeFileSync(join(snapshots, `${name}.scripts.json`),
                    JSON.stringify(scripts.get(own) ?? {}));
            }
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
        return { threads: held, gpu, rss: renderers.length === 0 ? null : Math.max(...renderers) };
    }
    finally
    {
        cdp.close();
        await shutdown(browser);
        server.close();
    }
}

if (isMain(import.meta.url))
{
    const args = process.argv.slice(2);
    /** @param {string} name @returns {string[]} */
    const all = name=>args.flatMap((one, at)=>(one === name ? [args[at + 1]] : []));
    const number = (/** @type {string} */ name, /** @type {number} */ fallback)=>
        Number(all(name)[0] ?? fallback);
    const program = args[0];
    if (!program || program.startsWith('--'))
    {
        console.error('usage: node tools/run/thread-heaps.mjs <program.exe> [--dist DIR]...');
        process.exit(1);
    }
    const dists = all('--dist').length > 0 ? all('--dist')
        : [join(REPO_ROOT, 'modules/core/dist')];
    /** Every run's figure, by build, thread and what is measured. @type {Map<string, number[]>} */
    const figures = new Map();
    /** @param {string} key @param {number} value */
    const note = (key, value)=>figures.set(key, [...figures.get(key) ?? [], value]);
    for (let run = 0; run < number('--runs', 5); run++)
    {
        for (const dist of dists)
        {
            const { threads, rss, gpu } = await measure(resolve(dist), program, {
                concurrency: number('--concurrency', 2), settle: number('--settle', 4000),
                realCanvas: args.includes('--real-canvas'),
                shownThere: args.includes('--shown-there'),
                snapshots: all('--snapshots')[0] ?? null });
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
