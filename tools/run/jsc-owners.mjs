#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whose memory a game holds on JavaScriptCore, Safari's engine, without a Mac: a bottle run on
 * Bun over a stand-in GPU that keeps no bytes, stopped at one place, by its count of calls to
 * the host, so two runs are compared there and not at a second. Then one owner at a time is let
 * go of and collected: the garbage, the translated modules. The difference is its cost. By the
 * process's own pages (smaps) and Bun's count of malloc by size, Linux alone. Bun's own
 * collection timer is off, which Safari has not. Bun is no dependency of ours: the caller says
 * where it is.
 *
 *     node tools/run/jsc-owners.mjs --bun PATH --bundle ID --calls N [--args '...'] [--memory MB]
 *         [--cork JSON] [--executors 1] [--graphics worker] [--root DIR] [--minutes 6]
 *
 * With several executors the wasm held is the sum of what each holds, a module two hold counted
 * twice; what is alive, and what is let go of, is the program's own thread's alone.
 */

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, isMain, number, option } from '../lib/common.mjs';

const RUN = fileURLToPath(new URL('./jsc-owners-run.mjs', import.meta.url));
const MB = 1048576;

/**
 * Bun's dump of malloc by size: a line a size class with its peak, total and current count. A
 * class holds what is up to a quarter smaller, past 16 KB up to four times.
 *
 * @param {string} text
 * @returns {{ bytes: number, count: number, sizes: [number, number][] }}
 */
export function mallocOf(text){
    /** @type {[number, number][]} */
    const sizes = [];
    for (const line of text.split('\n'))
    {
        const row = /^\s+(\d+)\s+\d+\s+\d+\s+(\d+)\s*$/.exec(line);
        if (row)
        {
            sizes.push([Number(row[1]), Number(row[2])]);
        }
    }
    return { bytes: sizes.reduce((sum, [size, count])=>sum + size * count, 0),
        count: sizes.reduce((sum, [, count])=>sum + count, 0), sizes };
}

/**
 * A reading as a line. `extra` is what JavaScriptCore counts as alive outside its heap, the
 * bottle's length among it, by which it puts off its collections.
 *
 * @param {{ name: string, rss: number, code: number, bottle: number, malloc: number,
 *     heap: { live: number, held: number, extra: number },
 *     wasm: { modules: number, held: number, alive: number } }} one
 */
export function readingLine({ name, rss, code, bottle, malloc, heap, wasm }){
    const mb = (/** @type {number} */ bytes)=>Math.round(bytes / MB);
    return `${name}: resident ${mb(rss)} MB: the bottle ${mb(bottle)}, malloc and the heaps ${
        mb(malloc)}, machine code ${mb(code)}, the rest ${mb(rss - bottle - malloc - code)};`
        + ` JS heap ${mb(heap.live)} live of ${mb(heap.held)}, extra ${mb(heap.extra)}; wasm ${
            (wasm.held / MB).toFixed(1)} held in ${wasm.modules} modules, ${
            (wasm.alive / MB).toFixed(1)} alive`;
}

/**
 * What went between two readings, a byte of the wasm let go of.
 * @typedef {Parameters<typeof readingLine>[0]} Reading
 * @param {Reading} before @param {Reading} after
 */
export function priceLine(before, after){
    const wasm = before.wasm.alive - after.wasm.alive;
    if (!(wasm > 0))
    {
        return 'the price of wasm: not measured, no module went';
    }
    const each = (/** @type {'malloc' | 'code'} */ kind)=>
        `${((before[kind] - after[kind]) / MB).toFixed(0)} MB of ${
            kind === 'code' ? 'machine code' : kind} (${
            ((before[kind] - after[kind]) / wasm).toFixed(1)} a byte)`;
    return `the price of ${(wasm / MB).toFixed(1)} MB of wasm let go of: ${each('malloc')}, ${
        each('code')}`;
}

/** @param {ReturnType<typeof mallocOf>} malloc @param {number} [most] */
export const sizesLine = ({ bytes, count, sizes }, most = 10)=>`${Math.round(bytes / MB)} MB by`
    + ` size class in ${count} allocations: ${[...sizes].sort((a, b)=>b[0] * b[1] - a[0] * a[1])
        .slice(0, most).map(([size, held])=>`${size} x ${held}`).join(', ')}`;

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
    const version = spawnSync(bun, ['-p', 'Bun.version + ", WebKit " + process.versions.webkit'],
        { encoding: 'utf8' });
    if (version.status !== 0)
    {
        fail(`${bun} is no Bun that runs here`);
    }
    const bundle = option(argv, '--bundle') ?? '';
    const calls = number(argv, '--calls', 0);
    if (bundle === '' || !(calls > 0))
    {
        fail('--bundle ID and --calls N say which program, and where in it it is stopped');
    }
    const root = resolve(/** @type {string} */ (option(argv, '--root', REPO_ROOT)));
    const ran = spawnSync(bun, [RUN, JSON.stringify({ root, bundle, calls,
        args: option(argv, '--args', ''), memory: number(argv, '--memory', 512),
        cork: JSON.parse(/** @type {string} */ (option(argv, '--cork', '{}'))),
        worker: option(argv, '--graphics') === 'worker',
        executors: number(argv, '--executors', 1),
        minutes: number(argv, '--minutes', 6) })],
    { encoding: 'utf8', cwd: REPO_ROOT, maxBuffer: 1 << 28,
        env: { ...process.env, BUN_GC_TIMER_DISABLE: '1' } });
    // A reading is a line of JSON; Bun's dump of malloc is what it printed before the line.
    const parts = ran.stderr.split(/^reading (.*)$/m);
    /** @type {any[]} */
    const readings = [];
    for (let at = 1; at < parts.length; at += 2)
    {
        readings.push({ ...JSON.parse(parts[at]), sizes: mallocOf(parts[at - 1]) });
    }
    if (ran.status !== 0 || readings.length < 3)
    {
        fail(/** @type {string} */ (parts.at(-1)).trim().split('\n').slice(-3).join(' ')
            || 'the run gave no readings');
    }
    console.log(`Bun ${version.stdout.trim()}, ${bundle} stopped after ${readings[0].calls} calls,`
        + ` ${readings[0].seconds} s, the engine of ${root}`);
    for (const reading of readings)
    {
        console.log(`${readingLine(reading)}\n    ${sizesLine(reading.sizes)}`);
    }
    console.log(priceLine(readings[1], readings[2]));
}
