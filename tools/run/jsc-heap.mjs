#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a run's garbage makes JavaScriptCore hold, without a Mac: the engine on Bun, which
 * runs on Safari's engine, over a program that never ends (`endless-programs.mjs`; those
 * that draw nothing), its main thread's heap read five times a second. V8 hides garbage
 * that JavaScriptCore keeps as blocks: the same live heap may hold several times as much.
 * Bun is no dependency of ours: the caller says where it is, and without it nothing is
 * measured. `--root` runs another checkout's engine, to set two trees side by side.
 *
 *     node tools/run/jsc-heap.mjs --bun PATH [--program input,threads,sound] [--root DIR]
 *         [--runs 1] [--settle 4] [--seconds 5]
 */

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, isMain, number, option } from '../lib/common.mjs';
import { ENDLESS } from '../lib/endless-programs.mjs';

const RUN = fileURLToPath(new URL('./jsc-heap-run.mjs', import.meta.url));

/**
 * A run's readings as a line. What lies outside the heap is taken off its size and its
 * capacity: JavaScriptCore counts it in both.
 * @param {{ steps: number, seconds: number, readings: { heapSize: number,
 *     heapCapacity: number, extraMemorySize: number, rss: number }[] }} run
 */
export function heapLine({ steps, seconds, readings }){
    const most = (/** @type {(one: any) => number} */ of)=>
        Math.round(Math.max(...readings.map(of)) / 1048576);
    return `${Math.round(steps / seconds)} calls a second; JS heap: ${
        most(one=>one.heapSize - one.extraMemorySize)} MB live, ${
        most(one=>one.heapCapacity - one.extraMemorySize)} MB held (most of ${
        readings.length} readings); rss ${most(one=>one.rss)} MB; extraMemorySize ${
        most(one=>one.extraMemorySize)} MB, which we do not understand yet`;
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const fail = (/** @type {string} */ why)=>{
        console.error(`not measured: ${why}`);
        process.exit(1);
    };
    const bun = option(argv, '--bun') ?? '';
    if (bun === '')
    {
        fail('--bun PATH says where Bun is (npm install bun, outside this repository)');
    }
    const version = spawnSync(bun, ['-p', 'Bun.version'], { encoding: 'utf8' });
    if (version.status !== 0)
    {
        fail(`${bun} is no Bun that runs here`);
    }
    const names = /** @type {string} */ (option(argv, '--program', 'input,threads')).split(',');
    for (const name of names)
    {
        if (!ENDLESS[name] || ENDLESS[name].graphics)
        {
            fail(`--program ${name}: one of ${Object.keys(ENDLESS)
                .filter(one=>!ENDLESS[one].graphics).join(', ')}`);
        }
    }
    const root = resolve(/** @type {string} */ (option(argv, '--root', REPO_ROOT)));
    console.log(`Bun ${version.stdout.trim()}, the engine of ${root}`);
    for (const name of names)
    {
        for (let run = 0; run < number(argv, '--runs', 1); run++)
        {
            const ran = spawnSync(bun, [RUN, root, name, String(number(argv, '--settle', 4)),
                String(number(argv, '--seconds', 5))], { encoding: 'utf8', cwd: REPO_ROOT,
                maxBuffer: 1 << 26 });
            if (ran.status !== 0)
            {
                fail(`${name}: ${ran.stderr.trim().split('\n').pop()}`);
            }
            console.log(`${name}: ${heapLine(JSON.parse(ran.stdout.trim().split('\n').pop()
                ?? ''))}`);
        }
    }
}
