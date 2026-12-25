/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which of our functions a settled program calls all along, by count: V8's own of every call on
 * the engine's thread, over programs that never end (`endless-programs.mjs`), each in a process
 * of its own. `--write` keeps them, by file and name, for `checks/check-garbage-forms.mjs`: what
 * is called hundreds of times a second is where a form of code that makes an object costs.
 *
 *     node tools/run/hot-functions.mjs [--program load,files] [--rate 500] [--seconds 3]
 *         [--top 20] [--write]
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, isMain, number, option } from '../lib/common.mjs';
import { functionsOf } from '../lib/function-names.mjs';

export const HOT_LIST = new URL('../checks/hot-functions.json', import.meta.url);
/** The programs that take each road of ours a game does; graphics, by its three oldest. */
const PROGRAMS = ['load', 'files', 'threads', 'input', 'sound', 'sound-waves', 'play', 'gdi',
    'gdi-depths', 'gl', 'd3d8', 'd3d9', 'd3d11'];
const SHIPPED = /\/modules\/(?:core|cork)\/src\/(?!.*\.(?:test|itest|fixture|setup|preload)\.js$)/;

/**
 * @typedef {{ file: string, name: string, rate: number }} Called  `rate`: calls a second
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
    await import('../../modules/cork/src/testing/workspace.preload.js');
    const { ENDLESS } = await import('../lib/endless-programs.mjs');
    const { createApp } = await import('../../modules/core/src/app.js');
    const { createFakeDevice } = await import(
        '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js');
    const program = ENDLESS[name];
    const session = new Session();
    session.connect();
    await session.post('Profiler.enable');
    await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
    const gpu = createFakeDevice({ workDone: true, quiet: true });
    setInterval(()=>gpu.finish(), 1);
    Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const app = await createApp({ executable: program.program(), imagePath: 'C:\\step.exe',
        .../** @type {any} */ (program.windows ? { windows: program.windows } : {}),
        device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
            adapter: { vendor: 'fake', architecture: '', description: 'stand-in' } } });
    let ended = '';
    app.run({ maxTurns: Infinity }).then((/** @type {number} */ code)=>{
        ended = `it exited ${code}`;
    }, (/** @type {Error} */ e)=>{
        ended = e.message;
    });
    await sleep(program.settle ?? 3000);
    await session.post('Profiler.takePreciseCoverage');
    const from = performance.now();
    await sleep(seconds * 1000);
    const { result } = await session.post('Profiler.takePreciseCoverage');
    if (ended !== '')
    {
        throw new Error(`${name}: not measured, ${ended}`);
    }
    process.stdout.write(`${JSON.stringify(calledIn(result,
        (performance.now() - from) / 1000))}\n`, ()=>process.exit(0));
}

/**
 * The functions called at least so often in one of the programs, by file.
 *
 * @param {Called[]} called @param {number} rate @returns {Record<string, string[]>}
 */
export function hotOf(called, rate){
    /** @type {Record<string, Set<string>>} */
    const hot = {};
    for (const one of called)
    {
        if (one.rate >= rate)
        {
            (hot[one.file] ??= new Set()).add(one.name);
        }
    }
    return Object.fromEntries(Object.keys(hot).sort().map(file=>[file, [...hot[file]].sort()]));
}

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
        for (const name of option(process.argv, '--program')?.split(',') ?? PROGRAMS)
        {
            const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--measure',
                name, '--seconds', String(seconds)], { encoding: 'utf8', maxBuffer: 1 << 28 });
            if (run.status !== 0)
            {
                throw new Error(`${name}: not measured\n${run.stderr}`);
            }
            const called = /** @type {Called[]} */ (JSON.parse(
                run.stdout.trim().split('\n').at(-1) ?? ''));
            all.push(...called);
            console.log(`${name}: ${called.length} functions called, ${
                called.filter(each=>each.rate >= rate).length} at least ${rate} times a second`);
            for (const { file, name: what, rate: often } of called
                .sort((a, b)=>b.rate - a.rate).slice(0, number(process.argv, '--top', 5)))
            {
                console.log(`  ${String(Math.round(often)).padStart(9)} ${file} ${what}`);
            }
        }
        const hot = hotOf(all, rate);
        console.log(`${Object.values(hot).flat().length} functions in ${
            Object.keys(hot).length} files`);
        if (process.argv.includes('--write'))
        {
            writeFileSync(HOT_LIST, `${JSON.stringify(hot, null, 1)}\n`);
        }
    }
}
