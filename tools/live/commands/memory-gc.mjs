/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every garbage collection of the page's threads over N seconds, from V8's
 * own trace (`disabled-by-default-v8.gc`): per thread, the minor and the full
 * ones, why each was made, their pauses, and, read off the last, the old
 * generation and the "global" sum V8 schedules full collections by, against
 * its limit. A CPU profile says only that collection took the time; this says
 * which collector and why: allocation, an old space at its limit, external
 * memory. A thread whose global sum sits at its limit collects whole at every
 * few megabytes, whatever allocates them.
 *
 *   node tools/live/live.mjs memory gc [seconds=6]
 *
 * Each thread is named by its worker, as `profile` names them: a mark made in
 * each worker (`performance.mark`, cleared at once) lands in the trace on its
 * thread. The collections the engine brings forward itself, by a buffer made
 * and dropped (`gc-nudge.js`), look to V8 like any other allocation; each
 * process's count of them over the window is said beside, and none counted is
 * the proof that none of the collections were ours.
 *
 * One full collection of the engine worker is asked for first, so that it
 * reports even when it would not have collected in the window.
 */
import { CdpEndpoint } from '../../lib/cdp.mjs';

const MARK = 'bottlify-worker:';

/**
 * Thread ids to worker names, by the marks the workers made in the trace.
 *
 * @param {any[]} events
 * @returns {Map<number, string>}
 */
export function threadLabels(events){
    return new Map(events.filter(event=>String(event.name).startsWith(MARK))
        .map(event=>[event.tid, String(event.name).slice(MARK.length)]));
}

/** Each process's nudges so far, by the cpu layer's figures. */
const NUDGES = `(async()=>{
    const app = window.__bottlify__.app;
    const ids = [...new Set(((await app.debug?.processes?.()) ?? []).map(one=>one.id))];
    const out = {};
    for (const id of ids.length > 0 ? ids : ['run'])
    {
        const d = id === 'run' ? await app.diagnostics() : await app.debug.diagnosticsOf(id);
        const cpu = (Array.isArray(d) ? d.find(x=>x.name === 'cpu') : d?.cpu)?.metrics ?? {};
        out[id] = [cpu.gcNudges ?? null, cpu.codeNudges ?? null];
    }
    return JSON.stringify(out);
})()`;

/** @param {string[]} args */
export async function run(args){
    const seconds = Number(args[0] ?? 6);
    const { PORT, connect } = await import('../../lib/connect.mjs');
    const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
    const browser = new CdpEndpoint(version.webSocketDebuggerUrl);
    await browser.open();
    /** @type {any[]} */
    const events = [];
    browser.on('Tracing.dataCollected', (/** @type {any} */ params)=>events.push(...params.value));
    const complete = new Promise(done=>browser.on('Tracing.tracingComplete', done));
    await browser.send('Tracing.start', { transferMode: 'ReportEvents',
        traceConfig: { includedCategories: ['disabled-by-default-v8.gc', 'blink.user_timing'] } });
    const { cdp, evaluate, namedWorkers } = await connect();
    const workers = await namedWorkers();
    /** @param {string} label */
    const mark = label=>`performance.mark('${MARK}${label}');`
        + ` performance.clearMarks('${MARK}${label}')`;
    await evaluate(mark('page'));
    for (const worker of workers)
    {
        await cdp.send('Runtime.evaluate', { expression: mark(worker.label) }, worker.sessionId)
            .catch(()=>{});
    }
    const nudgesBefore = JSON.parse(await evaluate(NUDGES));
    const engine = workers.filter(worker=>/engine\.worker/.test(worker.url)).at(-1);
    if (engine)
    {
        await cdp.send('HeapProfiler.collectGarbage', {}, engine.sessionId).catch(()=>{});
    }
    await new Promise(done=>setTimeout(done, seconds * 1000));
    const nudgesAfter = JSON.parse(await evaluate(NUDGES));
    await browser.send('Tracing.end');
    await Promise.race([complete, new Promise(done=>setTimeout(done, 60000))]);

    const labels = threadLabels(events);
    const engineTid = [...labels].find(([, label])=>label === engine?.label)?.[0];
    /** @type {Map<number, any[]>} */
    const byThread = new Map();
    for (const event of events)
    {
        if (event.name === 'V8.GCTraceGCNVP')
        {
            const record = JSON.parse(event.args.value);
            byThread.set(event.tid, [...byThread.get(event.tid) ?? [], record]);
        }
    }
    if (byThread.size === 0)
    {
        console.log('no collection was traced: the trace category gave nothing');
        process.exit(1);
    }
    /** @param {number} bytes */
    const mb = bytes=>`${(bytes / 1048576).toFixed(0)} MB`;
    const threads = [...byThread].sort((a, b)=>(b[1].at(-1).end_object_size ?? 0)
        - (a[1].at(-1).end_object_size ?? 0));
    for (const [tid, records] of threads)
    {
        const last = records.at(-1);
        /** @type {Map<string, { count: number, pause: number }>} */
        const kinds = new Map();
        for (const one of records)
        {
            const why = one.collector_reason ? ` (${one.collector_reason})` : '';
            const key = `${one.gc} ${one.reason}${why}`;
            const kind = kinds.get(key) ?? { count: 0, pause: 0 };
            kind.count++;
            kind.pause += one.pause ?? 0;
            kinds.set(key, kind);
        }
        console.log(`${labels.get(tid) ?? 'not named'} (thread ${tid}):`
            + ` ${records.length} collections,`
            + ` objects ${mb(last.end_object_size ?? 0)},`
            + ` old ${mb(last.end_old_gen_consumed_size ?? 0)},`
            + ` global ${mb(last.end_global_consumed_size ?? 0)}`
            + ` of a limit of ${mb(last.global_allocation_limit ?? 0)}`);
        for (const [key, kind] of [...kinds].sort((a, b)=>b[1].pause - a[1].pause))
        {
            // HeapProfiler.collectGarbage is a low memory notification to V8, which
            // collects in rounds until nothing more is freed.
            const ours = tid === engineTid && key.includes('low memory notification')
                ? ' (this command asked for them: its collectGarbage)' : '';
            console.log(`  ${String(kind.count).padStart(4)} x ${key},`
                + ` ${kind.pause.toFixed(0)} ms paused${ours}`);
        }
    }
    /** @param {number | null} now @param {number | null} then */
    const moved = (now, then)=>(now === null ? 'off or not measured' : now - (then ?? 0));
    for (const [id, [gc, code]] of Object.entries(nudgesAfter))
    {
        const [gcThen, codeThen] = nudgesBefore[id] ?? [null, null];
        console.log(`process ${id}: the engine's own nudges in the window - every few ms`
            + ` ${moved(gc, gcThen)}, for code let go ${moved(code, codeThen)} (on its process's`
            + ' thread; an executor\'s are not counted)');
    }
}
