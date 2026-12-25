/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { describeThreadTime, threadTime } from './thread-time.mjs';

/**
 * The browser's own sampling profiler, pointed at the threads the engine
 * runs on, and its profile folded into what a person reads: self time by
 * function and by file.
 *
 * Two things are here because two scenarios need them. The launcher scenario
 * samples the page's thread; the game harness runs the engine in a worker
 * (as the launcher does) and has to catch that worker as it is created,
 * which the browser does through auto-attach: the page's session is told to
 * attach every worker it spawns, paused at its first instruction, and each
 * one is given a profiler before it is let go. A worker's own workers (the
 * translator's) are attached the same way from the worker's session.
 *
 * A translated region is one wasm function named by its address (`r004ea329`,
 * see the translator's `emit-built.js`), so a fold by function name says which
 * regions the time went to; the frames of the interpreter, the runtime and the
 * host's layers are ordinary functions of their files.
 */

/**
 * Folds a CPU profile into the functions the thread spent its time in, by
 * self time, and into the files they live in. A wasm frame is keyed by its
 * function name alone under the file `wasm`, so thousands of one-function
 * modules fold by region rather than by module.
 *
 * @param {any} profile  Profiler's Profile.
 * @param {number} windowMs
 * @param {number} [keep]  rows per table
 * @param {string[]} [layout]  the memory layer's module layout: with it, translated regions
 *     are also folded by the guest module their entry is in, and named by module and offset
 */
export function summarise(profile, windowMs, keep = 40, layout = []){
    /** @type {Map<number, any>} */
    const nodes = new Map(profile.nodes.map((/** @type {any} */ node)=>[node.id, node]));
    /** @type {Map<number, number>} */
    const selfMicros = new Map();
    const samples = profile.samples ?? [];
    const deltas = profile.timeDeltas ?? [];
    for (let index = 0; index < samples.length; index++)
    {
        const id = samples[index];
        selfMicros.set(id, (selfMicros.get(id) ?? 0) + (deltas[index] ?? 0));
    }
    /** @type {Map<string, number>} */
    const byFunction = new Map();
    /** @type {Map<string, number>} */
    const byFile = new Map();
    let total = 0;
    for (const [id, micros] of selfMicros)
    {
        const node = nodes.get(id);
        const frame = node?.callFrame ?? {};
        const url = String(frame.url ?? '');
        const wasm = url.startsWith('wasm://');
        const file = wasm
            ? 'wasm'
            : url.split('/').pop() || `(${frame.functionName || 'program'})`;
        const line = (frame.lineNumber ?? -1) + 1;
        const name = wasm
            ? `${frame.functionName || 'wasm-function'} wasm`
            : `${frame.functionName || '(anonymous)'} ${file}:${line}`;
        byFunction.set(name, (byFunction.get(name) ?? 0) + micros);
        byFile.set(file, (byFile.get(file) ?? 0) + micros);
        total += micros;
    }
    const rows = (/** @type {Map<string, number>} */ map, /** @type {number} */ count)=>
        [...map].sort((left, right)=>right[1] - left[1]).slice(0, count)
            .map(([name, micros])=>({ name, ms: micros / 1000, share: micros / Math.max(1, total) }));
    // A region function is `r` and its entry's eight hex digits.
    const modules = layout.map(entry=>{
        const [name, extent] = entry.split(' ');
        const [base, size] = extent.split('+').map(Number);
        return { name, base, end: base + size };
    });
    /** @param {number} address */
    const moduleOf = address=>modules.find(one=>address >= one.base && address < one.end);
    /** @type {Map<string, number>} */
    const byModule = new Map();
    /** @type {Map<string, number>} */
    const regions = new Map();
    if (modules.length > 0)
    {
        for (const [name, micros] of byFunction)
        {
            const match = /^r([0-9a-f]{8}) wasm$/.exec(name);
            if (!match)
            {
                continue;
            }
            const address = parseInt(match[1], 16);
            const module = moduleOf(address);
            const key = module?.name ?? '<unmapped>';
            byModule.set(key, (byModule.get(key) ?? 0) + micros);
            regions.set(`${name.slice(0, 9)} ${module ? `${module.name}+0x${
                (address - module.base).toString(16)}` : '<unmapped>'}`, micros);
        }
    }
    return {
        sampledMs: total / 1000,
        time: threadTime(profile),
        functions: rows(byFunction, keep),
        files: rows(byFile, 16),
        modules: rows(byModule, 12),
        regions: rows(regions, 25),
    };
}

/**
 * Four milliseconds of a function named for the purpose, answering the
 * worker's performance.now() as it begins: the profile's samples in it say
 * where that moment is on the profile's own clock.
 */
const ANCHOR = '(function __bottlifyAnchor__(){const at=performance.now();'
    + 'while(performance.now()-at<4){}return at;})()';

/**
 * One isolate's heap as a snapshot (`HeapProfiler.takeHeapSnapshot`, which collects
 * first), written to `path` as it comes: what it holds and what holds it. The chunks
 * the browser sends carry no session, so only one snapshot may be in flight.
 *
 * @param {import('./cdp.mjs').CdpEndpoint} cdp
 * @param {string} session
 * @param {string} path
 * @param {boolean} [numbers]  the numbers' values as well (a function's place in its script)
 * @returns {Promise<boolean>} false when the isolate went away meanwhile
 */
export async function heapSnapshot(cdp, session, path, numbers = false){
    const { createWriteStream } = await import('node:fs');
    const file = createWriteStream(path);
    const off = cdp.on('HeapProfiler.addHeapSnapshotChunk', params=>{
        file.write(/** @type {any} */ (params).chunk);
    });
    try
    {
        await cdp.send('HeapProfiler.enable', {}, session);
        await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false,
            captureNumericValue: numbers }, session, 600_000);
        return true;
    }
    catch {
        return false;
    }
    finally
    {
        off();
        await new Promise(done=>file.end(done));
    }
}

/** The bytes between two samples of a worker's allocations. */
export const HEAP_INTERVAL = 32768;

/**
 * Profiles every worker a page creates from now on (and the workers those
 * create), each caught at its first instruction. `stop` answers one profile
 * per worker that was still alive, labelled by its script URL.
 *
 * With `heap`, each worker's allocations are sampled too, garbage included:
 * what a long collection pause is paid for is what was thrown away, which
 * the default sampling -- what survived -- does not show. `'old'` leaves out
 * what died young, so what remains is what lived long enough to be promoted:
 * the garbage only a full collection takes back.
 *
 * @param {import('./cdp.mjs').CdpEndpoint} cdp
 * @param {string} pageSessionId
 * With `cpu` false only the allocations are: V8 throws its compiled code away as the CPU profiler
 * starts, and a function called two thousand times a second is not back in the last compiler, which
 * makes no object of a fraction, within a window of twenty seconds. What a warm run makes is seen
 * with no CPU profile beside it.
 *
 * @param {{ intervalMicros?: number, heap?: 'all' | 'old' | null, cpu?: boolean }} [options]
 */
export async function profileWorkers(cdp, pageSessionId, options = {}){
    const interval = options.intervalMicros ?? 500;
    const heap = options.heap ?? null;
    const cpu = options.cpu ?? true;
    const sampleHeap = (/** @type {string} */ worker)=>cdp.send('HeapProfiler.startSampling', {
        samplingInterval: HEAP_INTERVAL,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: heap === 'all',
    }, worker);
    /** @type {Map<string, { url: string, name: string }>} */
    const sessions = new Map();
    // The window is over: the workers stay attached for `snapshots`, unprofiled.
    let stopped = false;
    const attach = (/** @type {string} */ sessionId)=>cdp.send('Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
    cdp.on('Target.attachedToTarget', async params=>{
        const info = params.targetInfo ?? {};
        const worker = params.sessionId;
        if (info.type !== 'worker' || typeof worker !== 'string')
        {
            return;
        }
        // A worker opened with a name has it for its title, one without its URL.
        sessions.set(worker, { url: String(info.url ?? ''), name: String(info.title ?? '') });
        try
        {
            await attach(worker);
            if (stopped)
            {
                return;
            }
            if (cpu)
            {
                await cdp.send('Profiler.enable', {}, worker);
                await cdp.send('Profiler.setSamplingInterval', { interval }, worker);
                await cdp.send('Profiler.start', {}, worker);
            }
            if (heap)
            {
                await cdp.send('HeapProfiler.enable', {}, worker);
                await sampleHeap(worker);
            }
        }
        catch {
            // A worker that went away between the two: nothing to profile.
        }
        finally
        {
            await cdp.send('Runtime.runIfWaitingForDebugger', {}, worker).catch(()=>{});
        }
    });
    cdp.on('Target.detachedFromTarget', params=>{
        sessions.delete(String(params.sessionId));
    });
    // A cross-origin-isolated page (`--coi`) is moved to a process of its own
    // as it loads, and the page session answers "Internal error" meanwhile:
    // ask again once it has settled.
    for (let attempt = 0; ; attempt++)
    {
        try
        {
            await attach(pageSessionId);
            break;
        }
        catch (e){
            if (attempt >= 20)
            {
                throw e;
            }
            await new Promise(done=>setTimeout(done, 250));
        }
    }
    return {
        /** Drops what every profiler has so far and starts it again: the window
         * then begins here, past a loading phase. */
        async restart(){
            if (stopped)
            {
                return;
            }
            for (const worker of sessions.keys())
            {
                if (cpu)
                {
                    await cdp.send('Profiler.stop', {}, worker).catch(()=>{});
                    await cdp.send('Profiler.start', {}, worker).catch(()=>{});
                }
                if (heap)
                {
                    await cdp.send('HeapProfiler.stopSampling', {}, worker).catch(()=>{});
                    await sampleHeap(worker).catch(()=>{});
                }
            }
        },
        /** @returns {Promise<{ url: string, name: string, profile: any, allocations: any }[]>} */
        async stop(){
            stopped = true;
            const out = [];
            for (const [worker, { url, name }] of sessions)
            {
                try
                {
                    // A mark both clocks see: the worker's performance.now() as a
                    // function of this name begins, and its samples in the profile.
                    // `live.mjs profile --drops` lays the frames over the profile by it.
                    const anchor = await cdp.send('Runtime.evaluate', { returnByValue: true,
                        expression: ANCHOR }, worker).catch(()=>null);
                    const { profile } = cpu ? await cdp.send('Profiler.stop', {}, worker)
                        : { profile: { nodes: [], samples: [], timeDeltas: [], startTime: 0,
                            endTime: 0 } };
                    if (typeof anchor?.result?.value === 'number')
                    {
                        profile.bottlifyAnchor = anchor.result.value;
                    }
                    const allocations = heap
                        ? (await cdp.send('HeapProfiler.stopSampling', {}, worker)
                            .catch(()=>({}))).profile ?? null
                        : null;
                    out.push({ url, name, profile, allocations });
                }
                catch {
                    // Gone, or never started.
                }
            }
            return out;
        },
        /**
         * The page's heap and each worker's (`HeapProfiler.takeHeapSnapshot`): what it
         * holds and what holds it, one worker at a time: the chunks the browser sends
         * carry no session, so only one snapshot is in flight. Each is written to
         * `pathFor(index)` as it comes. The profiles' window may have ended.
         *
         * @param {(index: number) => string} pathFor
         * @returns {Promise<{ url: string, path: string }[]>}
         */
        async snapshots(pathFor){
            const out = [];
            let index = 0;
            // The page's own thread first, whose session is no worker's.
            for (const [worker, { url }] of [...new Map([[pageSessionId,
                { url: 'the page', name: '' }]]), ...sessions])
            {
                const path = pathFor(index++);
                if (await heapSnapshot(cdp, worker, path))
                {
                    out.push({ url, path });
                }
            }
            return out;
        },
        /**
         * Each worker's heap as it stands: what the collector holds, and the
         * array buffers' bytes outside it, which push it to collect as well.
         *
         * @returns {Promise<{ url: string, usedSize: number, totalSize: number,
         *     backingStorageSize?: number }[]>}
         */
        async usage(){
            const out = [];
            for (const [worker, { url }] of sessions)
            {
                const one = await cdp.send('Runtime.getHeapUsage', {}, worker).catch(()=>null);
                if (one)
                {
                    out.push({ url, ...one });
                }
            }
            return out;
        },
    };
}

/**
 * Every worker's heap snapshot, or what to start the run with where nothing attached them.
 *
 * @param {Awaited<ReturnType<typeof profileWorkers>> | null} profiler
 * @param {(index: number) => string} pathFor
 */
export async function workerSnapshots(profiler, pathFor){
    return profiler === null
        ? 'not taken: no worker is attached; start the run with --worker --cpu-profile SECONDS'
            + ' (the snapshot may come after those seconds)'
        : profiler.snapshots(pathFor);
}

/**
 * The lines a report prints for one profiled thread.
 *
 * @param {string} label
 * @param {ReturnType<typeof summarise>} summary
 * @param {number} windowMs
 * @returns {string[]}
 */
export function describeProfile(label, summary, windowMs){
    const lines = [];
    lines.push(`  cpu profile of ${label}: ${describeThreadTime(summary.time)}; of ${
        windowMs.toFixed(0)} ms, ${summary.sampledMs.toFixed(0)} sampled`);
    lines.push('  by file:');
    for (const row of summary.files)
    {
        lines.push(`    ${(row.share * 100).toFixed(1).padStart(5)}%`
            + `  ${row.ms.toFixed(0).padStart(7)} ms  ${row.name}`);
    }
    lines.push('  by function, self time:');
    for (const row of summary.functions)
    {
        lines.push(`    ${(row.share * 100).toFixed(1).padStart(5)}%`
            + `  ${row.ms.toFixed(0).padStart(7)} ms  ${row.name}`);
    }
    if ((summary.modules ?? []).length > 0)
    {
        lines.push('  translated regions by guest module, self time:');
        for (const row of summary.modules ?? [])
        {
            lines.push(`    ${(row.share * 100).toFixed(1).padStart(5)}%`
                + `  ${row.ms.toFixed(0).padStart(7)} ms  ${row.name}`);
        }
        lines.push('  hottest translated regions:');
        for (const row of summary.regions ?? [])
        {
            lines.push(`    ${(row.share * 100).toFixed(1).padStart(5)}%`
                + `  ${row.ms.toFixed(0).padStart(7)} ms  ${row.name}`);
        }
    }
    return lines;
}
