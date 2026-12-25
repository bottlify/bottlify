/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which of our functions a settled program calls all along, by count: V8's own of every call on
 * every thread - the engine's, the executors', the translator's, the graphics worker's - over
 * programs that never end (`endless-programs.mjs`), each in a process of its own, or over a bundle
 * (`--bundle`), its GPU a stand-in. `--write` keeps them, by file and name, for
 * `checks/check-garbage-forms.mjs`: what is called hundreds of times a second is where a form of
 * code that makes an object costs. With `--bundle` it adds to those kept, and takes none off.
 *
 *     node tools/run/hot-functions.mjs [--program load,files] [--rate 500] [--seconds 3]
 *         [--top 5] [--write]
 *     node tools/run/hot-functions.mjs --bundle doom3 --args '+map game/demo_mc_underground'
 *         [--settle 120] [--memory 512] [--write]
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { FEATURES, bundledRun } from '../lib/bundled-run.mjs';
import { REPO_ROOT, isMain, number, option } from '../lib/common.mjs';
import { functionsOf } from '../lib/function-names.mjs';
import { countCalls } from '../lib/node-heaps.mjs';

export const HOT_LIST = new URL('../checks/hot-functions.json', import.meta.url);
/** The programs that take each road of ours a game does; graphics, by its three oldest. */
const PROGRAMS = ['load', 'files', 'threads', 'input', 'sound', 'sound-waves', 'play', 'gdi',
    'gdi-depths', 'gl', 'd3d8', 'd3d9', 'd3d11'];
const SHIPPED = /\/modules\/(?:core|cork)\/src\/(?!.*\.(?:test|itest|fixture|setup|preload)\.js$)/;

/**
 * @typedef {{ file: string, name: string, rate: number, thread?: string }} Called  `rate`: calls
 *     a second
 */

/**
 * The calls between two readings of V8's coverage, by function.
 *
 * @param {any[]} scripts  the second's: each reading starts the counts anew
 * @param {number} seconds @param {(url: string) => string} read
 * @returns {Called[]}
 */
export function calledIn(scripts, seconds, read = url=>readFileSync(fileURLToPath(url), 'utf8')){
    return scripts.filter(({ url })=>SHIPPED.test(url)).flatMap(({ url, functions })=>{
        const names = functionsOf(read(url));
        const file = relative(REPO_ROOT, fileURLToPath(url)).split('\\').join('/');
        return functions.flatMap((/** @type {any} */ { ranges: [{ startOffset, count }] })=>{
            const name = names.get(startOffset);
            return count > 0 && name !== undefined ? [{ file, name, rate: count / seconds }] : [];
        });
    });
}

/** Runs one program here and prints its calls, a line of JSON. @param {string} name @param {number} seconds */
async function measure(name, seconds){
    const calls = await countCalls();
    await import('../../modules/cork/src/testing/workspace.preload.js');
    const { ENDLESS } = await import('../lib/endless-programs.mjs');
    const { createApp } = await import('../../modules/core/src/app.js');
    const { graphicsThread } = await import(
        '../../modules/core/src/host/graphics-thread.fixture.js');
    const { createFakeDevice } = await import(
        '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js');
    const own = ENDLESS[name];
    const gpu = createFakeDevice({ workDone: true, quiet: true, empty: true });
    setInterval(()=>gpu.finish(), 1);
    Object.assign(gpu.device, { queue: gpu.queue, features: new Set(FEATURES),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const app = await createApp(/** @type {any} */ ({
        ...own ? { executable: own.program(), imagePath: 'C:\\step.exe',
            ...own.windows ? { windows: own.windows } : {} }
            : await bundledRun(name, option(process.argv, '--args', '') ?? '',
                number(process.argv, '--memory', 512)),
        ...own && !own.cores ? {} : { cpu: { cores: own?.cores ?? 2 }, cork: { config: {
            workerUrl: new URL('../../modules/cork/src/runtime/translator.worker.js',
                import.meta.url).href } } },
        device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
            adapter: { vendor: 'fake', architecture: '', description: 'stand-in' },
            ...own && !own.graphics ? {} : { openWorker: graphicsThread({ frames: 'none' },
                undefined, { features: FEATURES, empty: true }).openWorker } } }));
    let ended = '';
    app.run({ maxTurns: Infinity }).then((/** @type {number} */ code)=>{
        ended = `it exited ${code}`;
    }, (/** @type {Error} */ e)=>{
        ended = e.message;
    });
    await sleep(own ? own.settle ?? 3000 : number(process.argv, '--settle', 120) * 1000);
    await calls.take();
    const from = performance.now();
    await sleep(seconds * 1000);
    const took = await calls.take();
    if (ended !== '')
    {
        throw new Error(`${name}: not measured, ${ended}`);
    }
    const lasted = (performance.now() - from) / 1000;
    process.stdout.write(`${JSON.stringify(took.flatMap(({ name: thread, scripts })=>
        calledIn(scripts, lasted).map(one=>({ ...one, thread }))))}\n`, ()=>process.exit(0));
}

/**
 * The functions called at least so often in one of the programs, by file, each with the most it was
 * called a second, to two digits.
 *
 * @param {Called[]} called @param {number} rate @returns {Record<string, Record<string, number>>}
 */
export function hotOf(called, rate){
    /** @type {Map<string, Map<string, number>>} */
    const hot = new Map();
    for (const one of called.filter(each=>each.rate >= rate))
    {
        const names = hot.get(one.file) ?? new Map();
        hot.set(one.file, names);
        names.set(one.name, Math.max(names.get(one.name) ?? 0, Number(one.rate.toPrecision(2))));
    }
    return Object.fromEntries([...hot].sort(byName).map(([file, names])=>
        [file, Object.fromEntries([...names].sort(byName))]));
}
/** @param {[string, unknown]} a @param {[string, unknown]} b */
const byName = ([a], [b])=>(a < b ? -1 : 1);

if (isMain(import.meta.url))
{
    const seconds = number(process.argv, '--seconds', 3);
    const one = option(process.argv, '--measure');
    if (one)
    {
        await measure(one, seconds);
    }
    else
    {
        const rate = number(process.argv, '--rate', 500);
        /** @type {Called[]} */
        const all = [];
        const bundle = option(process.argv, '--bundle');
        for (const name of bundle ? [bundle]
            : option(process.argv, '--program')?.split(',') ?? PROGRAMS)
        {
            const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--measure',
                name, ...process.argv.slice(2)], { encoding: 'utf8', maxBuffer: 1 << 28 });
            if (run.status !== 0)
            {
                throw new Error(`${name}: not measured\n${run.stderr}`);
            }
            const called = /** @type {Called[]} */ (JSON.parse(
                run.stdout.trim().split('\n').at(-1) ?? ''));
            all.push(...called);
            console.log(`${name}: ${called.length} functions called, ${
                called.filter(each=>each.rate >= rate).length} at least ${rate} times a second`);
            for (const { file, name: what, rate: often, thread } of called
                .sort((a, b)=>b.rate - a.rate).slice(0, number(process.argv, '--top', 5)))
            {
                console.log(`  ${String(Math.round(often)).padStart(9)} ${thread} ${file} ${what}`);
            }
        }
        /** @type {Record<string, Record<string, number>>} */
        const kept = bundle ? JSON.parse(readFileSync(HOT_LIST, 'utf8')) : {};
        const hot = hotOf(all.concat(Object.entries(kept).flatMap(([file, names])=>
            Object.entries(names).map(([name, often])=>({ file, name, rate: often })))), rate);
        console.log(`${Object.values(hot).flatMap(Object.keys).length} functions in ${
            Object.keys(hot).length} files`);
        if (process.argv.includes('--write'))
        {
            writeFileSync(HOT_LIST, `${JSON.stringify(hot, null, 1)}\n`);
        }
    }
}
