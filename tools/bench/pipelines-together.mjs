/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether a frame's pipelines are there sooner asked for together than one by one, and on how many
 * threads of the browser's GPU process they are made: the page beside this file, an arm at a time,
 * with the processor time of each thread of that process taken from /proc around it (Linux). Then
 * each arm once more under Chrome's own trace, for how long each step was and on how many threads.
 *
 *     node tools/bench/pipelines-together.mjs [--pipelines 100] [--lines 60] [--rounds 3] [--card]
 *
 * `--card` opens a window and asks Chrome for Vulkan, which on Linux it gives a real card by.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { fileURLToPath } from 'node:url';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint } from '../lib/cdp.mjs';
import { isMain, median, number } from '../lib/common.mjs';
import { serveStatic } from '../lib/server.mjs';

/** A tick of /proc's processor time. */
const TICK_MS = 10;

/** The processor time of a process's threads so far, by thread. @param {number} pid */
function threadsOf(pid){
    /** @type {Map<string, { name: string, ms: number }>} */
    const threads = new Map();
    for (const id of readdirSync(`/proc/${pid}/task`))
    {
        try
        {
            const stat = readFileSync(`/proc/${pid}/task/${id}/stat`, 'utf8');
            // Past the name, which may have a space: the 14th and the 15th field of all.
            const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
            threads.set(id, { name: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')),
                ms: (Number(fields[11]) + Number(fields[12])) * TICK_MS });
        }
        catch {
            // It ended meanwhile.
        }
    }
    return threads;
}

/** The steps of a pipeline's making, by Dawn's names for them in Chrome's trace. */
const STEPS = Object.freeze({ 'DeviceBase::APICreateShaderModule': 'module',
    'DeviceBase::APICreateRenderPipeline': 'pipeline, asked for with no promise',
    'CreatePipelineAsyncEvent::InitializeImpl': 'pipeline, made aside',
    'tint::spirv::writer::Generate()': 'of it the shader written for the driver' });
/** What each came to. @param {any[]} events */
function stepsOf(events){
    return Object.entries(STEPS).flatMap(([name, what])=>{
        const its = events.filter(one=>one.ph === 'X' && one.name === name);
        const all = its.reduce((sum, one)=>sum + one.dur / 1000, 0);
        const threads = new Set(its.map(one=>one.tid)).size;
        return its.length === 0 ? []
            : [`${what}: ${its.length} times, ${all.toFixed(0)} ms in all, ${threads} threads`];
    });
}

/** @param {string[]} argv */
async function main(argv){
    const how = { pipelines: number(argv, '--pipelines', 100), lines: number(argv, '--lines', 60) };
    const rounds = number(argv, '--rounds', 3);
    const server = await serveStatic({ sandboxDir: fileURLToPath(new URL('./', import.meta.url)),
        srcDir: fileURLToPath(new URL('../../modules/core/src/', import.meta.url)), coi: true });
    const browser = await launchWithGpu(argv.includes('--card') ? { headed: true, hardware: true,
        extraFlags: ['--enable-features=Vulkan', '--use-angle=vulkan'] } : {}).catch(async error=>{
        await server.close();
        throw error;
    });
    const cdp = new CdpEndpoint(browser.browserWs);
    try
    {
        await cdp.open();
        const { targetId } = await cdp.send('Target.createTarget', {
            url: `http://127.0.0.1:${server.port}/sandbox/pipelines-together.html?driven` });
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        /** @param {string} expression */
        const evaluated = async expression=>{
            const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression,
                awaitPromise: true, returnByValue: true }, sessionId);
            if (exceptionDetails)
            {
                throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
            }
            return result.value;
        };
        for (let look = 0; look < 100 && !await evaluated('!!window.run'); look++)
        {
            await new Promise(resolve=>setTimeout(resolve, 100));
        }
        /** @type {Record<string, string>} */
        const arms = await evaluated('window.arms');
        await evaluated(`window.run('together', { pipelines: 2, lines: 4 })`);
        const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
        const gpu = processInfo.find((/** @type {any} */ one)=>one.type === 'GPU')?.id;
        console.log(`${how.pipelines} pipelines of ${how.lines} lines, ${rounds} rounds by turns; ${
            cpus().length} cores, ${cpus()[0].model}; load ${loadavg()[0].toFixed(1)}`);
        /** @type {Record<string, { ready: number, drawn: number | null, busy: string, cpu: number,
         *     main: number }[]>} */
        const seen = {};
        for (let round = 0; round < rounds; round++)
        {
            for (const arm of round % 2 ? Object.keys(arms).reverse() : Object.keys(arms))
            {
                const before = threadsOf(gpu);
                const { ready, drawn } = await evaluated(
                    `window.run(${JSON.stringify(arm)}, ${JSON.stringify(how)})`);
                const spent = [...threadsOf(gpu)].map(([id, { name, ms }])=>
                    ({ id, name, ms: ms - (before.get(id)?.ms ?? 0) })).filter(one=>one.ms >= 20)
                    .sort((a, b)=>b.ms - a.ms);
                const cpu = spent.reduce((sum, one)=>sum + one.ms, 0);
                (seen[arm] ??= []).push({ ready, drawn, cpu,
                    main: spent.find(one=>Number(one.id) === gpu)?.ms ?? 0,
                    busy: spent.map(one=>`${one.name} ${one.ms}`).join(', ') });
            }
        }
        for (const [arm, runs] of Object.entries(seen))
        {
            const all = runs.map(one=>one.ready);
            const drawn = runs.flatMap(one=>one.drawn ?? []);
            const took = drawn.length ? `, drawn with in ${median(drawn).toFixed(0)}` : '';
            console.log(`${arm}: ready in ${median(all).toFixed(0)} ms (${
                all.map(ms=>ms.toFixed(0)).join(', ')})${took}; the GPU process ${
                median(runs.map(one=>one.cpu))} ms of processor, its main thread ${
                median(runs.map(one=>one.main))}`);
            console.log(`    ${arms[arm]}`);
            console.log(`    the last: ${runs.at(-1)?.busy}`);
        }
        /** @type {any[]} */
        let events = [];
        /** @type {() => void} */
        let traced = ()=>{};
        cdp.on('Tracing.dataCollected', (/** @type {any} */ { value })=>void events.push(...value));
        cdp.on('Tracing.tracingComplete', ()=>traced());
        for (const arm of Object.keys(arms))
        {
            events = [];
            await cdp.send('Tracing.start', { transferMode: 'ReportEvents', traceConfig: {
                recordMode: 'recordAsMuchAsPossible', includedCategories: ['gpu.dawn',
                    'disabled-by-default-gpu.dawn'] } });
            await evaluated(`window.run(${JSON.stringify(arm)}, ${JSON.stringify(how)})`);
            const over = new Promise(resolve=>{
                traced = ()=>resolve(undefined);
            });
            await cdp.send('Tracing.end');
            await over;
            console.log(`${arm}, traced: ${stepsOf(events).join('; ') || 'no step known in it'}`);
        }
    }
    finally
    {
        cdp.close();
        await shutdown(browser);
        await server.close();
    }
}

if (isMain(import.meta.url))
{
    await main(process.argv.slice(2));
}
