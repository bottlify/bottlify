/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the browser's GPU process did over a stretch of a run (`game.mjs --gpu-trace FROM,TO`):
 * its threads by Dawn's own names of the work, and the longest tasks of its main thread with what
 * lay in each. Every WebGPU call of every page passes through that thread in turn, so a program's
 * write to a buffer waits for whatever is there before it.
 */

import { writeFileSync } from 'node:fs';

/** The command buffers' tasks, and Dawn's work in them: one event a call. */
const CATEGORIES = ['gpu', 'gpu.dawn', 'disabled-by-default-gpu.dawn', 'toplevel'];
const MAIN = 'CrGpuMain';
/** The events that hold the others, which would be counted twice. */
const HOLDERS = /^(?:ThreadControllerImpl::RunTask|ThreadPool_RunTask|Scheduler::RunTask|CommandBuffer|WebGPU|DawnCommands|GpuChannel::|DawnPlatformImpl::)/;

/**
 * @param {import('./cdp.mjs').CdpEndpoint} cdp @param {number} ms @param {string} path  the trace's
 * @returns {Promise<any[]>}  its events
 */
export async function takeGpuTrace(cdp, ms, path){
    /** @type {any[]} */
    const events = [];
    const offData = cdp.on('Tracing.dataCollected', params=>{
        events.push(.../** @type {any} */ (params).value);
    });
    /** @type {() => void} */
    let offComplete = ()=>{};
    const complete = new Promise(done=>{
        offComplete = cdp.on('Tracing.tracingComplete', ()=>done(undefined));
    });
    try
    {
        await cdp.send('Tracing.start', { transferMode: 'ReportEvents',
            traceConfig: { includedCategories: CATEGORIES, excludedCategories: ['*'] } });
        await new Promise(done=>setTimeout(done, ms));
        await cdp.send('Tracing.end');
        await complete;
    }
    finally
    {
        offData();
        offComplete();
    }
    writeFileSync(path, JSON.stringify({ traceEvents: events }));
    return events;
}

/** @param {any[]} events  within one stretch @returns {string}  counted and summed by name */
const byName = events=>{
    /** @type {Map<string, { count: number, us: number }>} */
    const names = new Map();
    for (const { name, dur } of events)
    {
        const one = names.get(name) ?? { count: 0, us: 0 };
        one.count++;
        one.us += dur;
        names.set(name, one);
    }
    return [...names].sort(([, a], [, b])=>b.us - a.us).slice(0, 6)
        .map(([name, { count, us }])=>`${name} ${count} (${Math.round(us / 1000)} ms)`).join(', ');
};

/**
 * @param {any[]} events  a trace's
 * @returns {string[]}
 */
export function gpuTraceLines(events){
    const named = (/** @type {string} */ what)=>new Map(events
        .filter(event=>event.ph === 'M' && event.name === what)
        .map(event=>[what === 'process_name' ? event.pid : `${event.pid}:${event.tid}`,
            String(event.args?.name)]));
    const processes = named('process_name');
    const threads = named('thread_name');
    const done = events.filter(event=>event.ph === 'X' && event.dur > 0
        && (processes.get(event.pid) ?? '').startsWith('GPU'));
    const threadOf = (/** @type {any} */ event)=>threads.get(`${event.pid}:${event.tid}`) ?? '?';
    const main = done.filter(event=>threadOf(event) === MAIN);
    if (main.length === 0)
    {
        return ['not measured: the trace holds nothing of the GPU process\'s main thread'];
    }
    const from = Math.min(...done.map(event=>event.ts));
    const long = Math.max(...done.map(event=>event.ts + event.dur)) - from;
    const work = done.filter(event=>!HOLDERS.test(event.name));
    const tasks = main.filter(event=>event.name === 'ThreadControllerImpl::RunTask')
        .sort((a, b)=>b.dur - a.dur);
    const busy = tasks.reduce((sum, task)=>sum + task.dur, 0);
    const within = (/** @type {any} */ task)=>work.filter(event=>threadOf(event) === MAIN
        && event.ts >= task.ts && event.ts < task.ts + task.dur);
    const ms = (/** @type {number} */ us)=>Math.round(us / 1000);
    return [
        `${ms(long)} ms traced; its main thread in tasks ${Math.round(100 * busy / long)} %`,
        `main thread: ${byName(work.filter(event=>threadOf(event) === MAIN)) || 'no work named'}`,
        `other threads: ${byName(work.filter(event=>threadOf(event) !== MAIN)) || 'no work named'}`,
        ...tasks.slice(0, 5).map(task=>`  a task of ${ms(task.dur)} ms at ${
            ms(task.ts - from)} ms: ${byName(within(task)) || 'no work named'}`),
    ];
}
