#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What objects a settled program has JavaScriptCore, Safari's engine, make on the engine's thread,
 * and where: the engine on Bun with its collections off, so that nothing made is lost, over a
 * program that never ends (`endless-programs.mjs`), or over the whole of `unpack`, which reads
 * and unpacks megabytes and meets new code all along, or of an .exe of your own. By kind it is
 * Bun's own count and exact. By place it is how often each expression that makes one ran
 * (`lib/jsc-places.mjs`), what the optimising compiler left out among it: a place counts only
 * where the kind's figure bears it out.
 *
 *     node tools/run/jsc-objects.mjs --bun PATH [--program files,gl,unpack,FILE.exe] [--args '...']
 *         [--kind all|JSLexicalEnvironment,Function] [--top 12] [--root DIR] [--settle 2]
 *         [--seconds 1.5]
 *     ... --program BUNDLE --memory 512 [--after 'C:\\App\\log.txt:12300'] a bottle of `bundles/`,
 *         settled once that file of its own is so long
 */

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, isMain, number, option } from '../lib/common.mjs';
import { ENDLESS } from '../lib/endless-programs.mjs';
import { ITERATOR } from '../lib/jsc-places.mjs';

const RUN = fileURLToPath(new URL('./jsc-objects-run.mjs', import.meta.url));

/**
 * @typedef {{ kind: string, file: string, line: number, name: string, count: number }} Place
 * @typedef {{ calls: number, turns: number, frames: number, megabytes: number, runs: number,
 *     seconds: number, bytes: number, made: Record<string, number>,
 *     places: Place[] }} Run
 */

/** What a run's figures are divided by: a frame, a thousand calls, a turn. @param {Run} run */
export const stepOf = ({ calls, turns, frames, megabytes, runs })=>(runs > 0
    ? { name: 'a run', steps: runs }
    : megabytes > 0 ? { name: 'a MB read', steps: megabytes }
        : frames > 10 ? { name: 'a frame', steps: frames }
            : calls > 2000 ? { name: 'a 1000 calls', steps: calls / 1000 }
                : { name: 'a turn', steps: turns });

/** Bytes of one of a kind, as Bun 1.4.5 makes a small one; `USUAL` for the others. */
const BYTES = /** @type {Record<string, number>} */ ({ JSLexicalEnvironment: 56, Function: 32,
    Object: 48, Array: 56, Uint8Array: 64, string: 32, Set: 312 });
const USUAL = 48;

/**
 * The heaviest places whatever the kind, and before them the heaviest files.
 *
 * @param {Place[]} places @param {number} steps @param {number} top @returns {string[]}
 */
function byWeight(places, steps, top){
    const each = places.filter(one=>one.kind !== ITERATOR)
        .map(one=>({ ...one, weight: one.count * (BYTES[one.kind] ?? USUAL) }))
        .sort((a, b)=>b.weight - a.weight);
    /** @type {Map<string, number>} */
    const files = new Map();
    for (const { file, weight } of each)
    {
        files.set(file, (files.get(file) ?? 0) + weight);
    }
    const told = (/** @type {number} */ bytes)=>(bytes / 1024 / steps).toFixed(2).padStart(10);
    return ['  by file, KB, the bytes of each reckoned by its kind:',
        ...[...files].sort((a, b)=>b[1] - a[1]).slice(0, top)
            .map(([file, bytes])=>`${told(bytes)}  ${file}`),
        '  by place:', ...each.slice(0, top).map(({ kind, file, line, name, count, weight })=>
            `${told(weight)}  ${(count / steps).toFixed(1)} ${kind} ${file}:${line} ${name}`)];
}

/**
 * A run's lines: every kind's exact count a step, then the places of the kinds asked for, or by
 * their weight whatever the kind (`all`).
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
    return [`${program}, ${Math.round(steps)} steps in ${run.seconds.toFixed(1)} s, ${
        (run.bytes / 1024 / steps).toFixed(1)} KB ${name}, objects: ${
        made.slice(0, 14).map(([kind, each])=>`${kind} ${each.toFixed(1)}`).join(', ')}`,
    ...kinds.flatMap(kind=>{
        if (kind === 'all')
        {
            return byWeight(run.places, steps, top);
        }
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
    const memory = number(argv, '--memory', 0);
    const [, after, bytes] = /^(.*):(\d+)$/.exec(option(argv, '--after') ?? '') ?? [];
    const bottle = memory === 0 ? {} : { memory, after, bytes: Number(bytes) };
    for (const program of programs)
    {
        const own = program.endsWith('.exe');
        if (memory === 0 && !own && program !== 'unpack' && !ENDLESS[program])
        {
            fail(`--program ${program}: an .exe, unpack, ${Object.keys(ENDLESS).join(', ')}`);
        }
        const ran = spawnSync(bun, [RUN, root, own ? resolve(program) : program,
            String(number(argv, '--settle', 2)),
            String(number(argv, '--seconds', 1.5)), option(argv, '--args', '') ?? '',
            JSON.stringify(bottle)],
        { encoding: 'utf8', cwd: REPO_ROOT,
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
