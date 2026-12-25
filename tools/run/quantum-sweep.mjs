/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * At which quantum does a race between a program's threads show? One program on one
 * executor and the virtual clock, where a run repeats, once for each quantum of a list:
 * each makes the threads' turns end elsewhere, so a fault met once in ten runs has a
 * quantum that meets it every time.
 *
 *     node tools/run/quantum-sweep.mjs <program.exe> [--args STRING] [--windows NAME]
 *         [--file HOST=GUEST]...
 *     node tools/run/quantum-sweep.mjs --game <bundle-id> --count REGEX
 *         [-- FLAG... of game.mjs]
 *   both: [--quanta 50000,70001,...] [--count REGEX]... [--jobs N] [--limit SECONDS]
 *
 * A program runs in Node, each run a process of its own; `--game` runs a bundle in the
 * browser by `game.mjs`, one at a time. `--count` counts the lines printed that match - the
 * program's own, or the report's - or adds up the number a group in it catches
 * (`'^wrong (\d+)'`). `game.mjs` prints a program's lines in more than one place: those it
 * starts with `[guest]` are each there once (`'\[guest\].*wrong (\d+)'`).
 *
 * What a run is told by is its exit code and its counts, or without a count all the program
 * printed. The first quantum of each outcome is run again: one that comes out otherwise is
 * said, and the exit code is 1.
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostFiles, isMain, number, option, options } from '../lib/common.mjs';

const QUANTA = '20011,30011,50021,70001,100003,130003,170003,250007,500009,1000003';

/**
 * @typedef {Object} Run
 * @property {number | string} code  the exit code, or why there is none
 * @property {string} text           what it printed
 * @property {number | null} instructions  guest instructions, null where not measured
 */

/**
 * What the lines matching `pattern` come to: how many, or the sum of what its group
 * caught - a number never printed is not a zero.
 *
 * @param {string} text @param {string} pattern
 * @returns {number | string}
 */
export function countIn(text, pattern){
    const found = [...text.matchAll(new RegExp(pattern, 'gm'))];
    const grouped = /** @type {RegExpExecArray} */ (new RegExp(`${pattern}|`).exec('')).length > 1;
    if (!grouped)
    {
        return found.length;
    }
    return found.length === 0 ? 'not printed'
        : found.reduce((sum, one)=>sum + Number(one[1]), 0);
}

/**
 * What a run is told from another by.
 *
 * @param {Run} run @param {string[]} counts
 */
export const outcomeOf = (run, counts)=>[`exit ${run.code}`, ...counts.length > 0
    ? counts.map(pattern=>`${pattern}: ${countIn(run.text, pattern)}`)
    : [run.text.trim().replaceAll(/\s*\n\s*/g, ' | ') || 'nothing printed']].join(', ');

/**
 * Each quantum's outcome, and the first of each kind run again.
 *
 * @param {number[]} quanta @param {string[]} counts @param {number} jobs
 * @param {(quantum: number) => Promise<Run>} runAt
 */
export async function sweep(quanta, counts, jobs, runAt){
    /** @param {number[]} list */
    const all = async list=>{
        /** @type {Run[]} */
        const runs = [];
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(jobs, list.length) }, async()=>{
            while (next < list.length)
            {
                const at = next++;
                runs[at] = await runAt(list[at]);
            }
        }));
        return runs;
    };
    const rows = (await all(quanta)).map((run, at)=>({ quantum: quanta[at],
        instructions: run.instructions, outcome: outcomeOf(run, counts) }));
    const firsts = rows.filter((row, at)=>
        rows.findIndex(({ outcome })=>outcome === row.outcome) === at);
    const again = await all(firsts.map(row=>row.quantum));
    return { rows, outcomes: firsts.map((row, at)=>({ outcome: row.outcome, quantum: row.quantum,
        of: rows.filter(other=>other.outcome === row.outcome).length,
        repeats: outcomeOf(again[at], counts) === row.outcome
            && again[at].instructions === row.instructions })) };
}

/** One run of a program in this process, its result the last line. @param {string[]} argv */
async function runHere(argv){
    const { createApp } = await import('../../modules/core/src/app.js');
    const program = argv[0];
    const app = await createApp({
        executable: new Uint8Array(readFileSync(program)),
        commandLine: `${basename(program)} ${option(argv, '--args', '')}`.trim(),
        windows: /** @type {any} */ (option(argv, '--windows')),
        files: hostFiles(argv),
        quantum: number(argv, '--quantum', 0),
        cpu: { cores: 1 },
        cork: { config: { clock: 'virtual' } } });
    let text = '';
    app.on('output', (/** @type {any} */ said)=>{
        text += said.text;
    });
    const code = await app.run({ maxTurns: Number.MAX_SAFE_INTEGER, timeoutMs: null });
    const cpu = /** @type {any[]} */ (app.debug.tables()).find(({ name })=>name === 'cpu');
    const result = JSON.stringify({ code, text, instructions: cpu.metrics.instructions });
    process.stdout.write(`\n${result}\n`, ()=>process.exit(0));
}

/**
 * A command's end and what it printed, ended itself past `limit` seconds.
 *
 * @param {string[]} args @param {number} limit
 * @returns {Promise<{ code: number | string, text: string, errors: string }>}
 */
const command = (args, limit)=>new Promise((resolve, reject)=>{
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    let errors = '';
    let late = false;
    child.stdout.setEncoding('utf8').on('data', more=>{
        text += more;
    });
    child.stderr.setEncoding('utf8').on('data', more=>{
        errors += more;
    });
    const timer = setTimeout(()=>{
        late = true;
        child.kill('SIGKILL');
    }, limit * 1000);
    child.on('error', reject);
    child.on('close', (code, signal)=>{
        clearTimeout(timer);
        resolve({ code: late ? `none in ${limit} s` : code ?? String(signal), text, errors });
    });
});

/** @param {string[]} all */
async function main(all){
    const end = all.indexOf('--');
    const argv = end < 0 ? all : all.slice(0, end);
    const gameFlags = end < 0 ? [] : all.slice(end + 1);
    const game = option(argv, '--game');
    const program = argv[0];
    if (game === undefined && (program === undefined || program.startsWith('--')))
    {
        throw new Error('quantum-sweep: a program, or --game <bundle-id>');
    }
    const quanta = String(option(argv, '--quanta', QUANTA)).split(',').map(Number);
    if (quanta.some(quantum=>!Number.isInteger(quantum) || quantum <= 0))
    {
        throw new Error(`quantum-sweep: --quanta wants instructions a turn, got ${quanta}`);
    }
    const counts = options(argv, '--count');
    if (game !== undefined && counts.length === 0)
    {
        throw new Error('quantum-sweep: --game wants a --count: its report holds times, which'
            + ' differ in every run');
    }
    const limit = number(argv, '--limit', game === undefined ? 600 : 3600);
    /** @type {(quantum: number) => Promise<Run>} */
    const runAt = game === undefined ? async quantum=>{
        const ended = await command([fileURLToPath(import.meta.url), '--inner', ...argv,
            '--quantum', String(quantum)], limit);
        if (ended.code !== 0)
        {
            return { code: `none (${ended.code}; ${ended.errors.trim().split('\n').pop()})`,
                text: ended.text, instructions: null };
        }
        return JSON.parse(/** @type {string} */ (ended.text.trim().split('\n').pop()));
    } : async quantum=>{
        const ended = await command([fileURLToPath(new URL('game.mjs', import.meta.url)), game,
            '--coi', '--executors', '1', '--cork-config', '{"clock":"virtual"}',
            '--quantum', String(quantum),
            ...gameFlags], limit);
        const ran = / (\d+) guest instructions/.exec(ended.text);
        return { ...ended, instructions: ran && Number(ran[1]) };
    };
    const jobs = game === undefined
        ? number(argv, '--jobs', Math.max(1, availableParallelism() - 1)) : 1;
    const { rows, outcomes } = await sweep(quanta, counts, jobs, runAt);
    for (const { quantum, instructions, outcome } of rows)
    {
        console.log(`quantum ${String(quantum).padStart(8)}  ${instructions === null
            ? 'instructions not measured' : `${instructions} instructions`}  ${outcome}`);
    }
    console.log(`\n${rows.length} runs, outcomes: ${outcomes.length}`);
    for (const { outcome, quantum, of, repeats } of outcomes)
    {
        console.log(`  ${of} x ${outcome}: --quantum ${quantum} ${repeats ? 'repeats it'
            : 'came out OTHERWISE when run again, so this program does not repeat'}`);
    }
    process.exitCode = outcomes.every(({ repeats })=>repeats) ? 0 : 1;
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    await (argv[0] === '--inner' ? runHere(argv.slice(1)) : main(argv));
}
