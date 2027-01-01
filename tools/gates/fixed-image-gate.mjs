/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether a 64-bit program that may not be moved from its base past 4 GiB, as games ship, draws
 * in the graphics worker of a real Chrome by each API: its own checks pass and nothing is lost.
 * `fixed-image.itest.js` says the same in node, on a stand-in GPU.
 *
 *     node tools/gates/fixed-image-gate.mjs [d3d7_64|d3d9_64|gl64|d3d11_64 ...]
 */

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fixedPastFourGiB } from '../../modules/core/src/fixed-base.fixture.js';
import { isMain } from '../lib/common.mjs';

const PROGRAMS = ['d3d7_64', 'd3d9_64', 'gl64', 'd3d11_64'];

/** @param {string} path */
const tool = path=>fileURLToPath(new URL(path, import.meta.url));

/**
 * What was wrong with a run, by what `game.mjs` printed of it; empty where nothing was. The exit
 * code counts the checks the program failed, and one that never ended has none.
 *
 * @param {string} said @returns {string[]}
 */
export function wrongWith(said){
    const lines = said.split(/\r?\n/);
    const wrong = lines.filter(line=>/\] FAIL\b|guest-fault/.test(line));
    // What was lost is a list of its own, to the first empty line.
    const lost = lines.findIndex(line=>line.startsWith('errors -- what the engine did not do:'));
    if (lost >= 0)
    {
        const end = lines.indexOf('', lost);
        wrong.push(...lines.slice(lost + 1, end < 0 ? lines.length : end));
    }
    const code = /\[exit\] \{"code":(-?\d+)/.exec(said)?.[1];
    return code === '0' ? wrong : [...wrong, code === undefined
        ? 'not measured: the program did not end' : `${code} of its checks failed`];
}

/** @param {string} dir @param {string} name */
async function run(dir, name){
    const options = { env: { ...process.env, BOTTLIFY_BUNDLES: dir }, maxBuffer: 1 << 26,
        timeout: 180_000 };
    const node = promisify(execFile);
    const source = join(dir, `${name}-source`);
    mkdirSync(source);
    writeFileSync(join(source, `${name}.exe`), fixedPastFourGiB(new Uint8Array(readFileSync(
        tool(`../../modules/core/test/fixtures/${name}.exe`)))));
    await node(process.execPath, [tool('../bundles/make-btl.mjs'), 'pack', source, name, '--store'],
        options);
    const said = await node(process.execPath, [tool('../run/game.mjs'), name, '--worker',
        '--graphics-worker', '--coi', '--memory', '512', '--run-seconds', '40'], options)
        .catch((/** @type {any} */ e)=>e);
    return `${said.stdout ?? ''}\n${said.stderr ?? ''}`;
}

/** @param {string[]} names */
async function main(names){
    const dir = mkdtempSync(join(tmpdir(), 'bottlify-fixed-image-'));
    try
    {
        for (const name of names)
        {
            const said = await run(dir, name);
            const wrong = wrongWith(said);
            process.exitCode = wrong.length > 0 ? 1 : process.exitCode;
            console.log(`${wrong.length > 0 ? 'FAIL' : 'ok  '} ${name} at its base past 4 GiB${
                wrong.map(line=>`\n       ${line.slice(0, 300)}`).join('')}`);
        }
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    const names = process.argv.slice(2);
    await main(names.length > 0 ? names : PROGRAMS);
}
