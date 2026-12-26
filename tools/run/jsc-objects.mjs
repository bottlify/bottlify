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
 *     node tools/run/jsc-objects.mjs --bun PATH --slope [--root A] [--root B]
 *
 * `--slope`: what a megabyte of `unpack` makes, told from what its start does by loads of 16 and
 * of 48 MB, five of each by turns and no counter in the source; of two roots, whether they
 * differ. The load and the stand-in GPU are this tree's for both.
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

/** The loads of a slope, in megabytes, and how many times each is run. */
const SLOPE = { short: 16, long: 48, rounds: 5 };
/**
 * The least difference of two roots that is told, a share: a tree against itself was up to 1.6 %
 * apart by the medians of three rounds with not one round of the two overlapping (Bun 1.4.5), and
 * two trees 8.7 % one way and 3.2 % the other on Bun 1.5.0, whose rounds scatter more.
 */
const BLUR = 0.04;

/** @typedef {{ short: number, long: number }} Round  bytes the load of each length made */

/** @param {number[]} values */
const median = values=>[...values].sort((a, b)=>a - b)[values.length >> 1];

/**
 * What a megabyte makes and what the start does, of the medians; and each round's own slope, the
 * least and the most: the measurement's noise. In KB.
 * @param {Round[]} rounds
 */
export function slopeOf(rounds){
    const short = median(rounds.map(one=>one.short)) / 1024;
    const long = median(rounds.map(one=>one.long)) / 1024;
    const each = (long - short) / (SLOPE.long - SLOPE.short);
    const own = rounds.map(one=>(one.long - one.short) / 1024 / (SLOPE.long - SLOPE.short));
    return { each, start: short - each * SLOPE.short, least: Math.min(...own),
        most: Math.max(...own) };
}

/**
 * A slope's lines, and of two roots which makes less: told only past `BLUR` and where no round of
 * one falls among the other's.
 *
 * @param {{ root: string, rounds: Round[] }[]} sides
 */
export function slopeLines(sides){
    const told = sides.map(({ root, rounds })=>({ root, ...slopeOf(rounds) }));
    const lines = told.map(({ root, each, start, least, most })=>
        `${each.toFixed(0)} KB a MB (rounds ${least.toFixed(0)} to ${most.toFixed(0)}), ${
            (start / 1024).toFixed(1)} MB to start  ${root}`);
    if (told.length === 2)
    {
        const [a, b] = told;
        const share = b.each / a.each - 1;
        const change = `${(100 * share).toFixed(1)} %`;
        lines.push(Math.abs(share) >= BLUR && (a.least > b.most || b.least > a.most)
            ? `the second makes ${b.each < a.each ? 'LESS' : 'MORE'} a MB: ${change}`
            : `no difference told: ${change}, ${Math.abs(share) < BLUR
                ? `less than the ${100 * BLUR} % told apart` : 'within the rounds\' own spread'}`);
    }
    return lines;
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
    const roots = argv.flatMap((arg, n)=>(arg === '--root' ? [resolve(argv[n + 1])] : []));
    const root = roots[0] ?? REPO_ROOT;
    /** One run in Bun. @param {string} from @param {string} program
     * @param {Record<string, any>} how @returns {Run} */
    const ranOf = (from, program, how)=>{
        const ran = spawnSync(bun, [RUN, from, program, String(number(argv, '--settle', 2)),
            String(number(argv, '--seconds', 1.5)), option(argv, '--args', '') ?? '',
            JSON.stringify(how)],
        { encoding: 'utf8', cwd: REPO_ROOT,
            maxBuffer: 1 << 28, env: { ...process.env, BUN_JSC_useGC: '0' } });
        const said = ran.stdout.trim().split('\n').pop() ?? '';
        if (ran.status !== 0 || !said.startsWith('{'))
        {
            fail(`${program}: ${ran.stderr.trim().split('\n').pop()}`);
        }
        return JSON.parse(said);
    };
    if (argv.includes('--slope'))
    {
        const sides = (roots.length > 0 ? roots : [root]).map(one=>
            ({ root: one, rounds: /** @type {Round[]} */ ([]) }));
        for (let round = 0; round < SLOPE.rounds; round++)
        {
            const made = sides.map(()=>({ short: 0, long: 0 }));
            for (const length of /** @type {const} */ (['short', 'long']))
            {
                // The one run first in a round is the one run last in the next.
                (round % 2 === 0 ? sides : [...sides].reverse()).forEach(side=>{
                    const n = sides.indexOf(side);
                    made[n][length] = ranOf(side.root, 'unpack',
                        { megabytes: SLOPE[length], bare: true }).bytes;
                });
            }
            sides.forEach((side, n)=>side.rounds.push(made[n]));
        }
        console.log(`Bun ${version?.stdout.trim()}, unpack of ${SLOPE.short} and ${SLOPE.long} MB,`
            + ` ${SLOPE.rounds} rounds, medians`);
        console.log(slopeLines(sides).join('\n'));
        process.exit(0);
    }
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
        console.log(objectLines(program,
            ranOf(root, own ? resolve(program) : program, bottle), kinds, number(argv, '--top', 12))
            .join('\n'));
    }
}
