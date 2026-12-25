#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What each thread of a program's tab in WebKit does, by time: the program's translated code by
 * its tier, the interpreter, a function of ours, and what of the engine runs under that function
 * (a slow lookup, a call into the page), which JavaScript's own profilers do not tell. A layer
 * preloaded into the page's process (`stack-samples.c`) keeps the stack of each thread that runs,
 * fifty times a second; the engine's JITDump names our code, its symbols the engine's.
 *
 *     what webkit-holds.mjs needs, and a build with names: BOTTLIFY_READABLE=1 npm run build
 *     node tools/run/webkit-samples.mjs <program.exe | bundle-id> --symbols DIR [--seconds 60]
 *         [--windows 20-30,45-60] [--from r3ee0000-r4300000 --for 11.5] [--under runSlice]
 *         [--args '...'] [--dist DIR] [--memory MB] [--top 15] [--times 50] [--threads 3]
 *
 * `--windows` in seconds of the process; `--from`, the first run of translated code in a range
 * of the program's addresses, `--for` so many seconds after it: a library's start, whenever it
 * is. `--under` a function of ours: every stack of the engine below it, whole.
 *
 * A row is some ms of a thread that ran or was ready to run, so with fewer cores than threads a
 * wait for a core is in it. Under some fifty samples a share says little. A callee the compiler
 * took into its caller wears the caller's name.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, bundleDir, isMain, number, option } from '../lib/common.mjs';
import { jitNames } from '../lib/jit-names.mjs';
import { placementOf } from '../../modules/installer/src/prefix.js';
import { ensureEntry } from './play.mjs';
import { namesOf } from './webkit-holds.mjs';
import { runInBrowser } from './webkit.mjs';

const MAGIC = 0x31504d4153544c42n;
/** The bytes of the file's head, and of a row before its addresses (`stack-samples.c`). */
const [HEAD, ROW] = [64, 16];
/** @typedef {{ ns: number, thread: number, at: number[] }} Sample */
/** A sample's stack by name, the nearest first; machine code's as `js> FTL: run#CA6L20`.
 * @typedef {{ ns: number, thread: number, names: string[] }} Named */

/** The layer built, in `directory`. @param {string} directory @returns {string} */
export function buildSampler(directory){
    const out = join(directory, 'libsamples.so');
    execFileSync('gcc', ['-O2', '-fno-omit-frame-pointer', '-shared', '-fPIC', '-Wall', '-Werror',
        '-o', out, fileURLToPath(new URL('./stack-samples.c', import.meta.url)), '-lpthread'],
    { stdio: ['ignore', 'inherit', 'inherit'] });
    return out;
}

/** @param {Buffer} file @returns {{ every: number, samples: Sample[] }}  `every` in ms */
export function readSamples(file){
    const word = (/** @type {number} */ at)=>Number(file.readBigUInt64LE(at));
    if (file.length < HEAD || file.readBigUInt64LE(0) !== MAGIC)
    {
        throw new Error('no samples: the layer was not loaded into the page\'s process');
    }
    const [most, depth, every, rows] = [1, 2, 3, 4].map(index=>word(index * 8));
    if (rows > most)
    {
        throw new Error(`the file was too small: ${rows} samples of ${most}`);
    }
    const samples = Array.from({ length: rows }, (_, index)=>{
        const from = HEAD + index * (ROW + 8 * depth);
        return { ns: word(from), thread: file.readUInt32LE(from + 8), at: Array.from({
            length: file.readUInt32LE(from + 12) }, (__, frame)=>word(from + ROW + frame * 8)) };
        // A thread that ended inside its own handler left a row begun.
    }).filter(({ at })=>at.length > 0);
    return { every: every / 1e6, samples };
}

const CODE = /^js> (\w+): (.*)$/;
/** The engine's own pieces of machine code, between our function and what it asked for. */
const PIECE = /Thunk|InlineCache/;

/**
 * What a sample says: `kind` whose time it is; `ours` the nearest function of ours, null where
 * wasm or the engine alone stood there; `below` what ran under that function, from it down.
 *
 * @param {string[]} names
 * @returns {{ kind: string, ours: string | null, below: string[] }}
 */
export function whatOf(names){
    /** @type {string[]} */
    const below = [];
    for (const name of names)
    {
        const [, tier, rest] = CODE.exec(name) ?? [];
        if (tier === undefined || PIECE.test(tier))
        {
            below.unshift(tier === undefined ? name : `${tier}: ${rest}`);
            continue;
        }
        if (tier.startsWith('Wasm'))
        {
            const kind = /\[r[0-9a-f]{8}\]/.test(rest) ? `translated code, ${tier.slice(4)}`
                : rest.startsWith('interp-wasm') ? 'the interpreter'
                    // A piece of a region is one kind, whichever region it is of.
                    : `other wasm: ${rest.replace(/\[r[0-9a-f]{8}/, '[r*')}`;
            return { kind, ours: null, below };
        }
        return { kind: 'our JavaScript', ours: rest.replace(/^#/, '(no name)#'), below };
    }
    return { kind: 'the engine alone', ours: null, below };
}

/**
 * The entries counted, the most first.
 *
 * @template T
 * @param {T[]} list @param {(one: T) => string} key @returns {[string, number][]}
 */
export const counted = (list, key)=>[...Map.groupBy(list, key)]
    .map(([name, { length }])=>/** @type {[string, number]} */ ([name, length]))
    .sort(([, a], [, b])=>b - a);

/**
 * When translated code of the addresses from `low` to `high` first ran, in ns.
 *
 * @param {Named[]} samples @param {number} low @param {number} high
 */
export function firstRun(samples, low, high){
    return samples.find(({ names })=>names.some(name=>{
        const region = /^js> Wasm.*\[r([0-9a-f]{8})\]/.exec(name);
        const at = region === null ? -1 : parseInt(region[1], 16);
        return at >= low && at < high;
    }))?.ns;
}

/**
 * The samples of a process that stands still, by name.
 *
 * @param {number} pid @param {string} directory  where the samples and the JITDump lie
 * @param {string | null} symbols
 */
export function readNamed(pid, directory, symbols){
    const file = join(directory, `samples-${pid}`);
    const { every, samples } = readSamples(existsSync(file) ? readFileSync(file) : Buffer.alloc(0));
    const dumps = readdirSync(directory).filter(name=>name.endsWith('.dump'))
        .map(name=>join(directory, name)).sort((a, b)=>statSync(b).size - statSync(a).size);
    const jit = jitNames(readFileSync(dumps[0]));
    const names = namesOf(samples.flatMap(({ at })=>at),
        readFileSync(`/proc/${pid}/smaps`, 'utf8'), symbols);
    return { every, samples: samples.map(({ at, ...row })=>({ ...row, names:
        at.flatMap((address, depth)=>{
            const known = /** @type {string[]} */ (names.get(address));
            // A caller's address is the one after its call, which may be another piece's first.
            return known[0] === '[machine code]'
                ? [`js> ${jit(depth === 0 ? address : address - 1, row.ns) ?? known[0]}`] : known;
        }) })) };
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const fail = (/** @type {string} */ why)=>{
        console.error(`not measured: ${why}`);
        process.exit(1);
    };
    const named = argv[0] ?? '';
    const symbols = option(argv, '--symbols') ?? null;
    if (named === '' || named.startsWith('--') || symbols === null)
    {
        fail('usage: node tools/run/webkit-samples.mjs <program.exe | bundle-id> --symbols DIR');
    }
    const pairs = (/** @type {string} */ name)=>(option(argv, name, '') ?? '').split(',')
        .filter(Boolean).map(one=>one.split('-'));
    const top = number(argv, '--top', 15);
    const directory = mkdtempSync(join(tmpdir(), 'webkit-samples-'));
    try
    {
        Object.assign(process.env, { LD_PRELOAD: buildSampler(directory), STACK_SAMPLES: directory,
            STACK_SAMPLES_ONLY: 'WebKitWebProcess', JSC_useJITDump: '1',
            STACK_SAMPLES_A_SECOND: String(number(argv, '--times', 50)),
            JSC_jitDumpDirectory: directory });
        const run = await runInBrowser({ dist: resolve(/** @type {string} */ (option(argv,
            '--dist', join(REPO_ROOT, 'modules/core/dist')))),
        ...existsSync(named)
            ? { entry: named, imagePath: 'C:\\App\\program.exe', prefix: null }
            : { entry: await ensureEntry(bundleDir(named)), ...placementOf(JSON.parse(
                readFileSync(join(bundleDir(named), 'manifest.json'), 'utf8'))) },
        args: option(argv, '--args', '') ?? '', memory: number(argv, '--memory', 512),
        executors: 1, cork: {}, seconds: number(argv, '--seconds', 60), every: 5, gc: false,
        atEnd: pid=>readNamed(pid, directory, symbols) });
        /** @type {ReturnType<typeof readNamed>} */
        const { every, samples } = run.atEnd;
        const first = samples[0]?.ns ?? 0;
        const windows = pairs('--windows').map(([from, to])=>[Number(from), Number(to)]);
        for (const [low, high] of pairs('--from'))
        {
            const at = firstRun(samples, parseInt(low.slice(1), 16), parseInt(high.slice(1), 16));
            if (at === undefined)
            {
                fail(`no translated code of ${low} to ${high} was seen to run`);
            }
            const from = (/** @type {number} */ (at) - first) / 1e9;
            windows.push([from, from + number(argv, '--for', 10)]);
        }
        console.log(run.agent);
        for (const [from, to] of windows.length > 0 ? windows : [[0, Infinity]])
        {
            const inside = samples.filter(({ ns })=>
                ns - first >= from * 1e9 && ns - first < to * 1e9);
            console.log(`from ${from.toFixed(1)} to ${to.toFixed(1)} s, a sample each ${every} ms`);
            for (const [thread] of counted(inside, one=>String(one.thread))
                .slice(0, number(argv, '--threads', 3)))
            {
                const mine = inside.filter(one=>String(one.thread) === thread)
                    .map(({ names })=>whatOf(names));
                const row = (/** @type {[string, number]} */ [name, times])=>
                    console.log(`${String(times).padStart(7)} ${
                        (times * 100 / mine.length).toFixed(1).padStart(5)} %  ${name}`);
                console.log(`thread ${thread}: ${mine.length} samples`);
                counted(mine, one=>one.kind).forEach(row);
                console.log(' our functions:');
                counted(mine.filter(({ ours })=>ours !== null), one=>String(one.ours))
                    .slice(0, top).forEach(row);
                const under = option(argv, '--under');
                if (under)
                {
                    console.log(` under ${under}:`);
                    counted(mine.filter(({ ours })=>ours?.startsWith(`${under}#`)), one=>
                        one.below.join(' > ') || 'its own code').slice(0, top).forEach(row);
                }
            }
        }
        console.log(run.losses.length > 0 ? `losses: ${run.losses.join('; ')}` : 'no losses');
    }
    catch (e){
        fail(/** @type {Error} */ (e).message);
    }
    finally
    {
        rmSync(directory, { recursive: true, force: true });
    }
}
