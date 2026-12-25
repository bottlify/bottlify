#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What objects a settled program has JavaScriptCore, Safari's engine, make on the engine's thread,
 * and where: the engine on Bun with its collections off, so that nothing made is lost, over a
 * program that never ends (`endless-programs.mjs`). By kind it is Bun's own count and exact. By
 * place it is how often each function and block ran (`lib/jsc-places.mjs`), what the optimising
 * compiler left out among it: a place counts only where the kind's exact figure bears it out.
 *
 *     node tools/run/jsc-objects.mjs --bun PATH [--program files,gl] [--kind
 *         JSLexicalEnvironment,Function] [--top 12] [--root DIR] [--settle 2] [--seconds 1.5]
 */

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, isMain, number, option } from '../lib/common.mjs';
import { ENDLESS } from '../lib/endless-programs.mjs';

const RUN = fileURLToPath(new URL('./jsc-objects-run.mjs', import.meta.url));

/**
 * @typedef {{ calls: number, turns: number, frames: number, made: Record<string, number>,
 *     places: { kind: string, file: string, line: number, name: string, count: number }[] }} Run
 */

/** What a run's figures are divided by: a frame, a thousand calls, a turn. @param {Run} run */
export const stepOf = ({ calls, turns, frames })=>(frames > 10 ? { name: 'a frame', steps: frames }
    : calls > 2000 ? { name: 'a 1000 calls', steps: calls / 1000 }
        : { name: 'a turn', steps: turns });

/**
 * A run's lines: every kind's exact count a step, then the places of the kinds asked for.
 *
 * @param {string} program @param {Run} run @param {string[]} kinds @param {number} top
 */
export function objectLines(program, run, kinds, top){
    const { name, steps } = stepOf(run);
    if (!(steps > 0))
    {
        return [`${program}: not measured, the program made no step`];
    }
    const made = Object.entries(run.made).map(([kind, count])=>
        /** @type {[string, number]} */ ([kind, count / steps]))
        .filter(([, each])=>each >= 0.05).sort((a, b)=>b[1] - a[1]);
    return [`${program}, ${Math.round(steps)} steps, objects ${name}: ${
        made.slice(0, 14).map(([kind, each])=>`${kind} ${each.toFixed(1)}`).join(', ')}`,
    ...kinds.flatMap(kind=>{
        const all = run.places.filter(one=>one.kind === kind);
        const sum = all.reduce((total, one)=>total + one.count, 0) / steps;
        return [`  ${kind}: made ${((run.made[kind] ?? 0) / steps).toFixed(1)}, by place ${
            sum.toFixed(1)}`, ...all.sort((a, b)=>b.count - a.count).slice(0, top)
            .map(({ file, line, name: at, count })=>
                `${(count / steps).toFixed(2).padStart(10)}  ${file}:${line} ${at}`)];
    })];
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const fail = (/** @type {string} */ why)=>{
        console.error(`not measured: ${why}`);
        process.exit(1);
    };
    const bun = option(argv, '--bun') ?? '';
    const version = bun === '' ? null : spawnSync(bun, ['-p', 'Bun.version'], { encoding: 'utf8' });
    if (version?.status !== 0)
    {
        fail('--bun PATH says where a Bun that runs here is (npm install bun, outside this'
            + ' repository)');
    }
    const programs = /** @type {string} */ (option(argv, '--program', 'files,gl')).split(',');
    const kinds = /** @type {string} */ (option(argv, '--kind', 'JSLexicalEnvironment')).split(',');
    const root = resolve(/** @type {string} */ (option(argv, '--root', REPO_ROOT)));
    console.log(`Bun ${version?.stdout.trim()}, the engine of ${root}`);
    for (const program of programs)
    {
        if (!ENDLESS[program])
        {
            fail(`--program ${program}: one of ${Object.keys(ENDLESS).join(', ')}`);
        }
        const ran = spawnSync(bun, [RUN, root, program, String(number(argv, '--settle', 2)),
            String(number(argv, '--seconds', 1.5))], { encoding: 'utf8', cwd: REPO_ROOT,
            maxBuffer: 1 << 28, env: { ...process.env, BUN_JSC_useGC: '0' } });
        const said = ran.stdout.trim().split('\n').pop() ?? '';
        if (ran.status !== 0 || !said.startsWith('{'))
        {
            fail(`${program}: ${ran.stderr.trim().split('\n').pop()}`);
        }
        console.log(objectLines(program, JSON.parse(said), kinds, number(argv, '--top', 12))
            .join('\n'));
    }
}
