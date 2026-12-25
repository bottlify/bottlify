/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * For the executor's fault alone, not for landing: a program played from a dist with V8's
 * sampling heap profiler on every thread from its first instruction, and at 60 and 115 s
 * whether it still runs, with what the journal said.
 *
 *     BOTTLIFY_BUNDLES=<folder> COV=<path a profile's name begins with> node \
 *         tools/run/executor-fault.mjs doom3 --dist modules/core/dist --runs 1 --concurrency 1 \
 *         --fake-gpu --memory 512 --settle 1 \
 *         --args '+set com_skipIntroVideos 1 +set r_fullscreen 0 +map game/demo_mc_underground'
 */

/**
 * What each thread of the shipped build holds while a program runs: its JavaScript heap after a
 * collection, the bytes of its ArrayBuffers and wasm memories, the source it loaded, and the
 * renderer process's resident memory (Linux). The page is `dist/core.js` as a site serves it,
 * each run a browser of its own.
 *
 *     node tools/run/thread-heaps.mjs <program.exe | bundle-id> [--dist DIR]... [--runs 5]
 *         [--concurrency 2] [--settle 4000] [--real-canvas | --fake-gpu] [--json]
 *         [--snapshots DIR] [--args '...'] [--memory MB]
 *
 * A bundle (`make-btl.mjs`) is played as a site plays it: a game in its level, `--settle` long
 * enough for the level to stand. `--fake-gpu` draws nothing (`lib/fake-gpu.mjs`), where a
 * software card would take the machine.
 *
 * `--snapshots` writes each thread's heap to DIR as well, for `read/heap-held.mjs`, once
 * its figures are taken.
 *
 * With several `--dist` their runs alternate, so two builds are measured under one load. The
 * program must still be running `--settle` ms after it started. Unless `--real-canvas`, the
 * canvas is a plain texture (`lib/canvas-texture.mjs`): where the browser draws in software a
 * real one loses the device, and the program measured stands still.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

/**
 * Runs in the page.
 *
 * @param {{ entry: string, bundle: string | null, args: string, memory: number | null,
 *     concurrency: number, fakeGpu: boolean }} how
 */
async function start({ entry, bundle, args, memory, concurrency, fakeGpu, idle }){
    const page = /** @type {any} */ (globalThis);
    const executable = new Uint8Array(await (await fetch(`/program/${entry}`)).arrayBuffer());
    const { createApp } = await import(/** @type {any} */ ('/dist/core.js'));
    const imagePath = `C:\\App\\${bundle ?? 'program.exe'}`;
    const app = await createApp({ executable, canvas: page.document.getElementById('c'),
        imagePath, commandLine: `"${imagePath}" ${args}`, exitNotice: false, concurrency, ...idle ? { cpu: { executorIdleMs: idle } } : {},
        ...bundle ? { bundle: { url: '/program/bundle.btl', id: 'program' } } : {},
        ...memory ? { memorySize: memory * 2 ** 20 } : {},
        ...fakeGpu ? {} : { gpuAdapter: 'software' }, device: { graphicsWorker: 'pixels' } });
    page.ended = null; page.app0 = app;
    app.run({ timeoutMs: 600_000 }).then((/** @type {number} */ code)=>{
        page.ended = `exit ${code}`;
    }, (/** @type {any} */ error)=>{
        page.ended = `failed: ${error?.message ?? error}`;
    });
    // From the clock every frame's time is written into: `app.frames()` hears of sizes alone.
    page.frames = async()=>{
        const range = await app.frameClock();
        const { openFrameClock } = await import(/** @type {any} */ ('/src/host/frame-clock.js'));
        return range ? openFrameClock(range).read(0, []) : 0;
    };
    page.recent = async()=>(await app.log.recent({ limit: 4000 })).filter(r=>/error|warn|loss|exit|fault/i.test(r.category+' '+r.level+' '+r.text)).slice(-25).map(r=>r.category+'|'+r.level+'|'+String(r.text).slice(0,4000));
    page.lost = async()=>(await app.log.recent({ limit: 400 }))
        .filter((/** @type {any} */ record)=>/gpu|loss/.test(record.category))
        .map((/** @type {any} */ record)=>record.text);
}

/**
 * @param {string} dist
 * @param {{ entry: string, bundle: string | null }} program  A file, and its place in the
 *     bundle beside it where it is a bundle's.
 * @param {{ concurrency: number, settle: number, realCanvas: boolean, fakeGpu: boolean,
 *     args: string, memory: number | null,
 *     snapshot?: (thread: string) => string }} how  Where a thread's snapshot goes, if one is taken.
 * @returns {Promise<{ threads: [string, Held][], rss: number | null,
 *     frames: number }>}
 */
async function measure(dist, program,
    { concurrency, settle, realCanvas, fakeGpu, args, memory, snapshot })
{
    const scratch = mkdtempSync(join(tmpdir(), 'thread-heaps-'));
    writeFileSync(join(scratch, 'index.html'), '<!doctype html><canvas id="c"></canvas>');
    writeFileSync(join(scratch, 'fake-gpu.js'), fakeGpu ? await fakeGpuModule() : '');
    const server = await serveStatic({ sandboxDir: scratch, srcDir: join(REPO_ROOT, 'modules/core/src'),
        coi: true,
        extra: [{ prefix: '/program/', root: dirname(resolve(program.entry)) },
            { prefix: '/dist/', root: dist }],
        // A worker's module comes before its code; what stands in for the canvas alone, after.
        script: (path, code)=>(!path.endsWith('worker.js') || !path.startsWith('/dist/') ? code
            : fakeGpu ? `import '/sandbox/fake-gpu.js';\n${code}`
                : realCanvas ? code : code + CANVAS_ON_TEXTURE) });
    const browser = await launchWithGpu({
        extraFlags: ['--use-webgpu-adapter=swiftshader'] });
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
        const covs=[];
        cdp.on('Target.attachedToTarget', async(e)=>{ if(e.targetInfo.type!=='worker')return; const n=e.targetInfo.url.split('/').pop(); const own=e.sessionId;
            try{ await cdp.send('HeapProfiler.enable',{},own); await cdp.send('HeapProfiler.startSampling',{samplingInterval:65536,includeObjectsCollectedByMajorGC:true,includeObjectsCollectedByMinorGC:true},own); covs.push([n,own]); await cdp.send('Target.setAutoAttach',{autoAttach:true,flatten:true,waitForDebuggerOnStart:true},own);}catch(x){console.log(x)}
            await cdp.send('Runtime.runIfWaitingForDebugger',{},own); });
        await cdp.send('Target.setAutoAttach',{autoAttach:true,flatten:true,waitForDebuggerOnStart:true},sessionId);
        await inPage(`(${start})(${JSON.stringify({ entry: basename(program.entry),
            bundle: program.bundle, args, memory, concurrency, fakeGpu, idle: Number(process.env.IDLE ?? 0) })})`);
        await wait(15000);
        const T0=Date.now(); const dump=async tag=>{ for (const [i,[n,own]] of covs.entries()){ try { const {profile}=await cdp.send('HeapProfiler.getSamplingProfile',{},own,120000); writeFileSync(`${process.env.COV}-${tag}-${i}-${n.replace('.worker.js','')}.heapprofile`, JSON.stringify(profile)); } catch(x){ console.log(tag,n,String(x)); } } console.log(tag,'frames',await inPage('globalThis.frames()'),'ended',await inPage('globalThis.ended')); console.log(tag,'opened',JSON.stringify(await inPage("(async()=>{const r=globalThis.app0?.diagnostics; if(!r) return null; const t=(await globalThis.app0.diagnostics('cpu')).find(x=>x.name==='cpu'); return [t.metrics.executorsClosed, t.metrics.executorsOpened, t.metrics.executorsLost]})()"))); if (await inPage('globalThis.ended') !== null || tag === '115') console.log(JSON.stringify(await inPage('globalThis.recent()'),null,1)); };
        for (const [tag,ms] of (process.env.TAGS ? JSON.parse(process.env.TAGS) : [['60',45000],['115',55000]])) { await wait(ms); await dump(tag); }
        return { threads: [], rss: null, frames: 0 };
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
        cdp.on('Debugger.scriptParsed', (/** @type {any} */ script, /** @type {string} */ own)=>
            source.set(own, (source.get(own) ?? 0) + script.length));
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
        const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
        const renderers = process.platform !== 'linux' ? [] : processInfo
            .filter((/** @type {any} */ one)=>one.type === 'renderer')
            .map((/** @type {any} */ one)=>Number(/VmRSS:\s+(\d+)/.exec(
                readFileSync(`/proc/${one.id}/status`, 'utf8'))?.[1]) / 1024);
        for (const [at, [name, own]] of snapshot ? threads.entries() : [])
        {
            if (!await heapSnapshot(cdp, own, /** @type {any} */ (snapshot)(`${at}-${name}`),
                true))
            {
                throw new Error(`no snapshot of the ${name} thread: it went away`);
            }
        }
        return { threads: held, frames: await inPage('globalThis.frames()'),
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
            const { threads, rss, frames } = await measure(resolve(dist), program, {
                concurrency: number('--concurrency', 2), settle: number('--settle', 4000),
                realCanvas: args.includes('--real-canvas'), fakeGpu: args.includes('--fake-gpu'),
                args: all('--args')[0] ?? '', memory: number('--memory', 0) || null,
                snapshot: snapshots === undefined ? undefined : thread=>join(snapshots,
                    `${dists.indexOf(dist)}-${run}-${thread}.heapsnapshot`) });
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
