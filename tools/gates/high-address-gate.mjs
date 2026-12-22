/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether a frame costs the same garbage wherever the program's memory lies. A browser's V8
 * makes a number above 2^30 on the heap at each call it is handed to, so a path that reads the
 * guest by an address a word - a command ring's records were - costs nothing in a small
 * program and a megabyte a frame in a game, whose memory lies past its level's. Node makes
 * them above 2^31 alone, which no 32-bit program's address reaches: only a browser can tell.
 *
 * Each program runs twice in Chromium on the stand-in GPU, the second time with 1.1 GB of its
 * address space reserved before its first instruction, and what each thread of ours allocates
 * a frame, garbage included, may not grow by more than `GROWN` and `SPARE`.
 *
 *     node tools/gates/high-address-gate.mjs [gl|d3d8|d3d9 ...]
 */

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { d3d8FramesProgram } from '../fixtures/d3d8-frames-program.mjs';
import { framesProgram } from '../fixtures/d3d9-frames-program.mjs';
import { glFramesProgram } from '../fixtures/gl-frames-program.mjs';
import { isMain } from '../lib/common.mjs';

const RESERVE = 0x44000000;
const frames = 0x7fffffff;

/** Each a program whose device's command ring carries a frame. @type {Record<string, (reserve: number) => Uint8Array>} */
const PROGRAMS = {
    gl: reserve=>glFramesProgram({ frames, draws: 400, buffered: true, reserve }),
    d3d8: reserve=>d3d8FramesProgram({ frames, draws: 400, reserve }),
    d3d9: reserve=>framesProgram({ frames, draws: 400, queries: 0, immediate: true, reserve }),
};

/** How many times its bytes with the memory low a thread may make with it high. */
export const GROWN = 1.5;
/** And the bytes a frame beside: a run's own spread, more than a small thread's whole. */
export const SPARE = 20_000;

/** The threads held, by their script. @type {Record<string, RegExp>} */
const THREADS = { engine: /\/game\/worker\.js/, 'graphics worker': /graphics\.worker\.js/ };

/**
 * The bytes a frame each thread allocated, by `game.mjs`'s report. Throws where it gives none:
 * a run not measured is no run that passed.
 *
 * @param {string} report @returns {Record<string, number>}
 */
export function bytesAFrame(report){
    /** @type {Record<string, number>} */
    const made = {};
    let thread = '';
    for (const line of report.split('\n'))
    {
        if (/cpu profile of /.test(line))
        {
            thread = Object.keys(THREADS).find(name=>THREADS[name].test(line)) ?? '';
        }
        const bytes = /^\s+\d+ bytes, \d+ a second, (\d+) a frame/.exec(line);
        if (bytes && thread !== '')
        {
            made[thread] = Number(bytes[1]);
        }
    }
    const missing = Object.keys(THREADS).filter(name=>!(made[name] > 0));
    if (missing.length > 0)
    {
        throw new Error(`not measured: no bytes a frame of the ${missing.join(' and the ')}\n${
            report.slice(-1500)}`);
    }
    return made;
}

/**
 * The threads whose bytes grew with the address.
 *
 * @param {Record<string, number>} low @param {Record<string, number>} high
 */
export const grown = (low, high)=>Object.keys(THREADS).filter(
    name=>high[name] > low[name] * GROWN + SPARE);

/** @param {string} dir @param {string} id @param {Uint8Array} exe */
async function run(dir, id, exe){
    const node = promisify(execFile);
    const options = { env: { ...process.env, BOTTLIFY_BUNDLES: dir }, maxBuffer: 1 << 26,
        timeout: 180_000 };
    const source = join(dir, `${id}-source`);
    mkdirSync(source);
    writeFileSync(join(source, `${id}.exe`), exe);
    const tool = (/** @type {string} */ path)=>fileURLToPath(new URL(path, import.meta.url));
    await node(process.execPath, [tool('../bundles/make-btl.mjs'), 'pack', source, id, '--store'],
        options);
    // It exits 1: the program ends none, and is stopped at its time.
    const said = await node(process.execPath, [tool('../run/game.mjs'), id, '--worker',
        '--graphics-worker', '--fake-gpu', '--coi', '--memory', '512', '--cpu-profile', '8',
        '--heap-profile', '--wait', '10', '--run-seconds', '28'], options)
        .catch((/** @type {any} */ e)=>e);
    return bytesAFrame(String(said.stdout ?? said));
}

/** @param {string[]} names */
async function main(names){
    const dir = mkdtempSync(join(tmpdir(), 'bottlify-high-address-'));
    let failed = 0;
    try
    {
        for (const name of names)
        {
            const program = PROGRAMS[name];
            if (!program)
            {
                throw new Error(`no program ${name}: ${Object.keys(PROGRAMS).join(', ')}`);
            }
            const low = await run(dir, `${name}low`, program(0));
            const high = await run(dir, `${name}high`, program(RESERVE));
            const more = grown(low, high);
            failed += more.length;
            for (const thread of Object.keys(THREADS))
            {
                console.log(`${more.includes(thread) ? 'FAIL' : 'ok  '} ${name}, ${thread}: ${
                    low[thread]} bytes a frame with its memory low, ${high[thread]} above 1.1 GB`);
            }
        }
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
    process.exitCode = failed > 0 ? 1 : 0;
}

if (isMain(import.meta.url))
{
    await main(process.argv.length > 2 ? process.argv.slice(2) : Object.keys(PROGRAMS));
}
