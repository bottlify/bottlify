#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which places put a new key into a Map or a Set, or take one out, in a settled program, by
 * thread and a frame. A key put in and taken out leaves 34 to 66 bytes for the collector of
 * JavaScriptCore, Safari's engine (Bun 1.4.4, maps of none to 30,000 keys besides), and a
 * profile of V8's books what the tables take on whatever ran then. The programs are the garbage
 * gate's (`lib/endless-programs.mjs`).
 *
 *     node tools/run/map-keys.mjs [--program gl,gl-lists,ddraw] [--settle 12] [--seconds 5]
 *         [--top 12] [--json]
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain, number, option } from '../lib/common.mjs';
import { ENDLESS } from '../lib/endless-programs.mjs';

/** @param {string} name */
const beside = name=>fileURLToPath(new URL(name, import.meta.url));

/** Keys put in and taken out on purpose in the window, on the engine's thread. */
export const KNOWN = 1000;
const KNOWN_PLACE = /churnKnown /;
/** The stand-in GPU's: no program of ours makes them. */
const STAND_IN = /fake-device[\w.-]*fixture\.js/;

/**
 * @typedef {{ name: string, last: boolean, again: number, counted: [string, number][] }} Told
 *     a thread's counts; `last` once it has told what it saw, not that it began
 */

/**
 * What a run told, a step: the made on purpose taken out, and an error where it was not seen.
 *
 * @param {Told[]} threads @param {number} steps
 */
export function keysOf(threads, steps){
    const engine = threads.find(({ name })=>name === 'engine');
    const known = engine?.counted.filter(([place])=>KNOWN_PLACE.test(place)) ?? [];
    if (known.length !== 2 || known.some(([, count])=>count !== KNOWN))
    {
        throw new Error(`not measured: ${KNOWN} keys put in and taken out on purpose were`
            + ` counted as ${known.map(([, count])=>count).join(' and ') || 'none'}`);
    }
    if (!(steps > 0))
    {
        throw new Error(`not measured: ${steps} steps`);
    }
    return threads.map(({ name, last, again, counted })=>{
        const places = counted
            .filter(([place])=>!KNOWN_PLACE.test(place) && !STAND_IN.test(place))
            .sort((a, b)=>b[1] - a[1])
            .map(([place, count])=>({ place, each: count / steps }));
        const sum = (/** @type {string} */ what)=>places
            .filter(({ place })=>place.split(' ')[1] === what)
            .reduce((all, { each })=>all + each, 0);
        return { name, silent: !last, made: sum('new'), gone: sum('gone'), again: again / steps,
            places };
    });
}

/** @param {ReturnType<typeof keysOf>} threads @param {number} top */
export function linesOf(threads, top){
    return threads.flatMap(({ name, silent, made, gone, again, places })=>(silent
        ? [`  ${name}: not measured, it slept through and told nothing`]
        : [`  ${name}: ${made.toFixed(2)} keys new, ${gone.toFixed(2)} gone, ${
            again.toFixed(2)} set that were there`,
        ...places.slice(0, top).map(({ place, each })=>`${each.toFixed(2).padStart(10)}  ${
            place}`)]));
}

/** @param {string} program @param {{ settle: number, seconds: number }} how */
export function countKeys(program, { settle, seconds }){
    const dir = mkdtempSync(join(tmpdir(), 'map-keys-'));
    try
    {
        const from = Date.now() + settle * 1000;
        const run = spawnSync(process.execPath, ['--import', beside('./map-keys.preload.mjs'),
            beside('./map-keys-run.mjs'), program], { encoding: 'utf8', env: { ...process.env,
            MAP_KEYS_DIR: dir, MAP_KEYS_FROM: String(from),
            MAP_KEYS_UNTIL: String(from + seconds * 1000), MAP_KEYS_KNOWN: String(KNOWN) } });
        const line = run.stdout.trim().split('\n').at(-1) ?? '';
        if (run.status !== 0 || !line.startsWith('{'))
        {
            throw new Error(`not measured: the run ended ${run.status}: ${
                run.stderr.trim().slice(-600)}`);
        }
        const { steps, ended } = JSON.parse(line);
        if (ended)
        {
            throw new Error(`not measured: ${ended}`);
        }
        const told = readdirSync(dir).map(file=>JSON.parse(readFileSync(join(dir, file),
            'utf8')));
        return { steps, threads: keysOf(told, steps) };
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const programs = (option(argv, '--program') ?? 'gl').split(',');
    const how = { settle: number(argv, '--settle', 12), seconds: number(argv, '--seconds', 5) };
    const top = number(argv, '--top', 12);
    for (const program of programs)
    {
        if (!Object.hasOwn(ENDLESS, program))
        {
            console.error(`no program ${program}; there are ${Object.keys(ENDLESS).join(', ')}`);
            process.exit(1);
        }
        try
        {
            const { steps, threads } = countKeys(program, how);
            console.log(argv.includes('--json') ? JSON.stringify({ program, steps, threads })
                : [`${program}: ${Math.round(steps)} steps in ${how.seconds} s, a step:`,
                    ...linesOf(threads, top)].join('\n'));
        }
        catch (e){
            console.error(`${program}: ${/** @type {Error} */ (e).message}`);
            process.exitCode = 1;
        }
    }
}
