#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every gate in a real browser, one after another: the one list of them, in the order they run,
 * with what each may take. A gate past its time is ended with the browsers it opened. Each says
 * how it ended as it ends, a table says all of them at the end, and one that did not pass makes
 * the run fail; none is tried twice. What a gate wrote is in `tools/run/reports/gates/cdp-<name>.txt`.
 * The build is made anew before them, its folder emptied: a worker left there by an older one
 * failed `cdp:words` falsely. One at a time and nothing beside them, as some hold a clock.
 *
 *     npm run cdp:all [-- [--no-build] NAME...]
 *
 * A `cdp:*` of package.json is in this list or in `NOT_GATES` with why; `check-catalog.mjs`
 * fails on one that is in neither.
 */

import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

const REPORTS = join(REPO_ROOT, 'tools/run/reports/gates');
/** What a gate that did not pass wrote last, shown at once. */
const TAIL = 15;
/** What the build before them may take; it takes 40 s. */
const BUILD_S = 600;

/**
 * @typedef {{ name: string, args?: string[], limitS: number }} Gate  `name`: past `cdp:`,
 *     `args`: what it is given, `limitS`: past which it hangs
 */

/**
 * CI's first, then those no workflow runs. The seconds are of 4 cores drawing in software
 * (Chrome 159, 26.12.2026), a limit several times them.
 * @type {readonly Gate[]}
 */
export const GATES = [
    { name: 'probe', limitS: 600 }, // 1 to 3 s
    { name: 'shaders', limitS: 600 }, // 16 to 24
    { name: 'clip', limitS: 600 }, // 2
    { name: 'kinds', limitS: 600 }, // 20
    { name: 'lighting', limitS: 600 }, // 4
    { name: 'spirv', limitS: 600 }, // 2
    { name: 'tess', limitS: 600 }, // 133 to 174
    { name: 'gs', limitS: 600 }, // 2
    { name: 'pull', limitS: 600 }, // 5
    { name: 'sm5', limitS: 600 }, // 150
    { name: 'triangle', args: ['--graphics-worker'], limitS: 600 }, // 3
    { name: 'glsl', limitS: 600 }, // 3
    { name: 'arb', limitS: 600 }, // 3 to 6
    { name: 'player', limitS: 900 }, // 248 to 266
    { name: 'rust', limitS: 900 }, // about 250
    { name: 'shown', limitS: 900 }, // as player
    { name: 'bench', limitS: 600 }, // 12 to 15
    { name: 'sound', limitS: 900 }, // 8
    { name: 'stages', limitS: 900 }, // 22 to 31
    { name: 'language', limitS: 600 }, // 39 to 45
    { name: 'depths', limitS: 300 }, // 6
    { name: 'assembly', limitS: 300 }, // 20
    { name: 'formats', limitS: 300 }, // 12
    { name: 'values', limitS: 120 }, // 6
    { name: 'texels', limitS: 900 }, // 84 to 86
    { name: 'words', limitS: 900 }, // 4
    { name: 'high', limitS: 900 }, // 194 to 199
    { name: 'blocks', limitS: 900 }, // 2
    { name: 'table', limitS: 300 }, // 2
    { name: 'd3d10', limitS: 300 }, // 2
    { name: 'past', limitS: 300 }, // 2
    { name: 'http', limitS: 300 }, // 17
    { name: 'fixed', limitS: 900 }, // 60 to 80
    { name: 'modules', limitS: 300 }, // 2
    { name: 'bottle', limitS: 600 },
    { name: 'kept', limitS: 900 },
    { name: 'copies', limitS: 600 }, // 20 to 30
];

/** The other `cdp:*`, and why each is none. @type {Record<string, string>} */
export const NOT_GATES = {
    all: 'this',
    game: 'plays a game, which no repository has',
    frames: 'reads frames of a game',
    text: 'draws text to be looked at, and judges nothing',
    reference: 'by hand, on a machine that has Mesa: ten minutes against another OpenGL',
    garbage: 'by hand and before main: its list is taken on a quiet machine, over ten minutes',
};

/**
 * What the list and package.json do not agree in, a line each.
 * @param {Record<string, string>} scripts  package.json's
 */
export function listProblems(scripts){
    const there = Object.keys(scripts).filter(name=>name.startsWith('cdp:'))
        .map(name=>name.slice('cdp:'.length));
    const listed = GATES.map(({ name })=>name);
    return [
        ...there.filter(name=>!listed.includes(name) && !Object.hasOwn(NOT_GATES, name))
            .map(name=>`cdp:${name} is in no list of tools/gates/all.mjs: put it among the GATES,`
                + ' or into NOT_GATES with why'),
        ...[...listed, ...Object.keys(NOT_GATES)].filter(name=>!there.includes(name))
            .map(name=>`tools/gates/all.mjs lists cdp:${name}, which package.json has not`),
        ...listed.filter((name, at)=>listed.indexOf(name) !== at || Object.hasOwn(NOT_GATES, name))
            .map(name=>`tools/gates/all.mjs lists cdp:${name} twice`)];
}

/** @typedef {{ name: string, end: 'passed' | 'FAILED' | 'TIMED OUT', seconds: number,
 *     last: string[] }} Ended */

/**
 * Runs a command to its end or its time's.
 * @param {string} name @param {string[]} command @param {number} limitS @param {string} [log]
 * @returns {Promise<Ended>}
 */
export function runGate(name, [program, ...args], limitS, log){
    const began = performance.now();
    return new Promise(done=>{
        // A group of its own: a gate that hangs is ended with its browser and its server.
        const child = spawn(program, args, { cwd: REPO_ROOT, detached: true,
            stdio: ['ignore', 'pipe', 'pipe'] });
        const file = log === undefined ? null : createWriteStream(log);
        let text = '';
        let late = false;
        for (const stream of [child.stdout, child.stderr])
        {
            stream.on('data', piece=>{
                text = (text + piece).slice(-20_000);
                file?.write(piece);
            });
        }
        const timer = setTimeout(()=>{
            late = true;
            try
            {
                process.kill(-(/** @type {number} */ (child.pid)), 'SIGKILL');
            }
            catch {
                // It ended by itself meanwhile.
            }
        }, limitS * 1000);
        /** @param {boolean} passed */
        const end = passed=>{
            clearTimeout(timer);
            file?.end();
            done({ name, end: late ? 'TIMED OUT' : passed ? 'passed' : 'FAILED',
                seconds: (performance.now() - began) / 1000,
                last: text.trimEnd().split('\n').slice(-TAIL) });
        };
        child.on('error', e=>{
            text += e.message;
            end(false);
        });
        child.on('close', code=>end(code === 0));
    });
}

/** The table of a run. @param {Ended[]} ended */
export const tableOf = ended=>[...ended.map(({ name, end, seconds })=>
    `${end.padEnd(10)} ${seconds.toFixed(0).padStart(5)} s  ${name}`),
`${ended.length} run, ${ended.filter(({ end })=>end !== 'passed').length} not passed, ${
    (ended.reduce((sum, { seconds })=>sum + seconds, 0) / 60).toFixed(1)} min`];

if (isMain(import.meta.url))
{
    const names = process.argv.slice(2).filter(arg=>arg !== '--no-build');
    const unknown = names.filter(name=>!GATES.some(gate=>gate.name === name));
    if (unknown.length > 0)
    {
        throw new Error(`no gate ${unknown.join(', ')}: ${GATES.map(({ name })=>name).join(', ')}`);
    }
    const { scripts } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    mkdirSync(REPORTS, { recursive: true });
    /** @type {Ended[]} */
    const ended = [];
    /** @param {string} name @param {string[]} command @param {number} limitS */
    const run = async(name, command, limitS)=>{
        const one = await runGate(name, command, limitS, join(REPORTS, `${name.replace(/\W+/g, '-')}.txt`));
        ended.push(one);
        console.log(`${tableOf([one])[0]}: ${one.last.at(-1)}`);
        one.end === 'passed' || console.log(one.last.map(line=>`    ${line}`).join('\n'));
        return one.end === 'passed';
    };
    let built = true;
    if (!process.argv.includes('--no-build'))
    {
        ['core', 'cork'].forEach(one=>rmSync(join(REPO_ROOT, 'modules', one, 'dist'),
            { recursive: true, force: true }));
        built = await run('the build', ['npm', 'run', 'build'], BUILD_S);
    }
    // Over a build that failed there is nothing to judge.
    for (const { name, args = [], limitS } of built ? GATES : [])
    {
        if (names.length === 0 || names.includes(name))
        {
            await run(`cdp:${name}`, [...scripts[`cdp:${name}`].split(' '), ...args], limitS);
        }
    }
    console.log(`\n${tableOf(ended).join('\n')}`);
    process.exitCode = ended.every(({ end })=>end === 'passed') ? 0 : 1;
}
