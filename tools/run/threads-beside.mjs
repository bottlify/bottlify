/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What threads of one priority cost one another, for the scheduler's rule of whose turn it is
 * (`roadmap/decisions.md` A311, whose table this prints): lookups two threads do in one archive
 * and are cut in half in, a frame beside threads that compute, how soon those are done, a wait's
 * end beside seven of them, and the calls of a thread that spins on Sleep(0).
 *
 *     node tools/run/threads-beside.mjs [--roots A,B] [--runs 5] [--only lookups,frame,...]
 *
 * `--roots` are checkouts to compare, each with its modules installed, and a column each; the
 * runs go by turns, each in a process of its own, on the machine's clock. It times: nothing
 * else is to run beside it.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { besideFigures, besideProgram } from '../fixtures/beside-program.mjs';
import { isMain, number, option } from '../lib/common.mjs';

const HERE = resolve(fileURLToPath(new URL('../..', import.meta.url)));

/** An archive as `test/fixtures/src/archive.c` reads it. */
const ENTRIES = 512;
const DATA = 16384;
const RECORD = 64;

/** 9.8 thousand million instructions, four a turn. */
const LONG = 2_450_000_000;

/**
 * Each row's programs. `figures` names what is read of a run; a row of several programs is
 * their worst.
 * @type {Record<string, { cores: number[], programs: any[], figures: Record<string, string> }>}
 */
export const ROWS = {
    lookups: { cores: [3], programs: ['archive', 'archive64'].flatMap(name=>
        [0, 2].map(lock=>({ archive: name, args: `opens 1500 20000 ${lock}` }))),
    figures: { wrong: 'lookups cut in half, the worst of four programs, of 3000' } },
    frame: { cores: [1, 2, 3], programs: [{ calls: 8000, wait: 1, equals: 1, turns: LONG }],
        figures: { median: 'a frame beside a computing thread, median ms',
            over: 'of them over 25 ms, %', done: 'that thread done in, s' } },
    wait: { cores: [1], programs: [{ calls: 500, wait: 10, equals: 7, turns: LONG / 10 }],
        figures: { median: 'a frame of Sleep(10) beside seven, median ms',
            p95: 'its 95th percentile, ms', longest: 'its longest, ms' } },
    spin: { cores: [1], programs: [{ calls: 0, wait: 0, equals: 1, turns: LONG / 10 }],
        figures: { frames: 'calls of a Sleep(0) loop beside a computing thread',
            done: 'the thread beside that loop done in, s' } },
};

/** @param {number[]} values @param {number} share */
export const at = (values, share)=>[...values].sort((a, b)=>a - b)[
    Math.min(values.length - 1, Math.floor(values.length * share))];

/** The figures of one run of the beside program. @param {string} text @param {any} shape */
export function framesOf(text, shape){
    const { frames, ms, doneMs } = besideFigures(text, shape);
    // The first frames translate the program.
    const steady = ms.slice(Math.min(20, ms.length >> 1));
    return { frames, done: doneMs === null ? null : doneMs / 1000,
        ...steady.length > 0 && { median: at(steady, 0.5), p95: at(steady, 0.95),
            longest: Math.max(...steady),
            over: 100 * steady.filter(one=>one > 25).length / steady.length } };
}

/** One program in this process, its figures the last line. */
async function runHere(/** @type {any} */ { root, program, cores }){
    const { createApp } = await import(pathToFileURL(`${root}/modules/core/src/app.js`).href);
    const archive = new Uint8Array(ENTRIES * (DATA + RECORD));
    for (let entry = 0; entry < ENTRIES; entry++)
    {
        new DataView(archive.buffer).setUint32(ENTRIES * DATA + entry * RECORD, entry, true);
    }
    const app = await createApp({ cpu: { cores }, windows: 'win7',
        ...program.archive ? {
            executable: new Uint8Array(readFileSync(
                `${HERE}/modules/core/test/fixtures/${program.archive}.exe`)),
            commandLine: `${program.archive}.exe |${program.args}`,
            files: [{ path: 'C:\\Game\\archive.iwd', bytes: archive }] }
            : { executable: besideProgram(program) } });
    let text = '';
    app.on('output', (/** @type {any} */ said)=>{
        text += said.text;
    });
    const code = await app.run({ maxTurns: Number.MAX_SAFE_INTEGER, timeoutMs: 300_000 });
    if (code !== 0)
    {
        throw new Error(`the program ended with ${code}`);
    }
    const wrong = Number(/^wrong (\d+)$/m.exec(text)?.[1] ?? NaN);
    const figures = program.archive ? { wrong } : framesOf(text, program);
    process.stdout.write(`\n${JSON.stringify(figures)}\n`, ()=>process.exit(0));
}

/** @param {number | null} value */
const said = value=>(value === null ? 'not done' : value >= 100 ? value.toFixed(0)
    : value.toFixed(1));

/**
 * A row's cell: the median of the runs, and every one of them.
 * @param {(number | null)[]} runs
 */
export function cell(runs){
    if (runs.some(run=>run === undefined || Number.isNaN(run)))
    {
        throw new Error('a run gave no such figure');
    }
    // One not done is the longest of all.
    const middle = at(runs.map(run=>run ?? Infinity), 0.5);
    return `${said(middle === Infinity ? null : middle)} (${runs.map(said).join(', ')})`;
}

function main(){
    const argv = process.argv.slice(2);
    const roots = String(option(argv, '--roots', HERE)).split(',').map(root=>resolve(root));
    const runs = number(argv, '--runs', 5);
    const names = String(option(argv, '--only', Object.keys(ROWS).join(','))).split(',');
    /** @type {Map<string, (number | null)[][]>} */
    const table = new Map();
    for (const name of names)
    {
        const row = ROWS[name];
        if (row === undefined)
        {
            throw new Error(`no row ${name}: ${Object.keys(ROWS).join(', ')}`);
        }
        for (const cores of row.cores)
        {
            for (let run = 0; run < runs; run++)
            {
                for (let turn = 0; turn < roots.length; turn++)
                {
                    const arm = (run + turn) % roots.length;
                    const got = row.programs.map(program=>{
                        const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url),
                            '--run', JSON.stringify({ root: roots[arm], program, cores })],
                        { encoding: 'utf8', maxBuffer: 1 << 26 });
                        if (child.status !== 0)
                        {
                            throw new Error(`${name} in ${roots[arm]}: ${
                                child.stderr.slice(-2000)}`);
                        }
                        return JSON.parse(child.stdout.trim().split('\n').at(-1) ?? '');
                    });
                    for (const [figure, what] of Object.entries(row.figures))
                    {
                        const line = `${what}, executors ${cores}`;
                        const cells = table.get(line) ?? roots.map(()=>[]);
                        table.set(line, cells);
                        cells[arm].push(got.length === 1 ? got[0][figure]
                            : Math.max(...got.map(one=>one[figure])));
                    }
                }
            }
        }
    }
    console.log(`Node ${process.versions.node}, ${cpus().length} cores (${cpus()[0]?.model}),`
        + ` median of ${runs} runs (each)`);
    console.log(`| | ${roots.join(' | ')} |\n|${' --- |'.repeat(roots.length + 1)}`);
    for (const [line, cells] of table)
    {
        console.log(`| ${line} | ${cells.map(cell).join(' | ')} |`);
    }
}

if (isMain(import.meta.url))
{
    const one = option(process.argv, '--run');
    if (one !== undefined)
    {
        await runHere(JSON.parse(one));
    }
    else
    {
        main();
    }
}
