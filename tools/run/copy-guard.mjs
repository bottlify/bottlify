#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where does core copy the program's bytes out of guest memory, or pour bytes it
 * made into it, while tests run? Runs node tests under tools/lib/copy-guard.mjs
 * and lists every such copy by the core function that made it, with its count
 * and bytes. What copy-inventory.mjs reads in the code, this sees in the data,
 * through any chain of helpers. A view to look at, run by hand: nothing runs it
 * by default and it fails nothing.
 *
 *     node tools/run/copy-guard.mjs [--out FILE] [test files or globs ...]
 *
 * With no files it runs core's integration tests (`modules/core/src/**\/*.itest.js`),
 * which drive the real engine over marked guest memory, in parts of PART files,
 * one runner each, the parts' sites added up. The list goes to `--out`
 * (default tools/run/reports/copy-guard.txt) and the progress line to
 * tools/run/reports/test-progress.txt.
 */

import { globSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync }
    from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMain } from '../lib/common.mjs';
import { runTests } from '../lib/test-run.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const GUARD = pathToFileURL(join(ROOT, 'tools/lib/copy-guard.mjs')).href;
/** Where a region emitted on a test's main thread is built, as core's own scripts place it. */
const WORKSPACE = pathToFileURL(join(ROOT,
    'modules/cork/src/testing/workspace.preload.js')).href;
/** A whole test file's time: under the guard one takes twice its own, some a minute. */
const FILE_LIMIT_MS = 300_000;
const DEFAULT = ['modules/core/src/**/*.itest.js'];
/** Files a part runs, one runner each. */
const PART = 40;

/** @typedef {{ site: string, kind: string, count: number, bytes: number }} Site */

/**
 * The guard's sites of every thread, added up by site and kind.
 *
 * @param {string} dir
 * @returns {Site[]}
 */
export function gather(dir){
    /** @type {Map<string, Site>} */
    const all = new Map();
    for (const file of readdirSync(dir).filter(name=>name.endsWith('.json')))
    {
        const listed = /** @type {Site[]} */ (JSON.parse(readFileSync(join(dir, file), 'utf8')));
        for (const one of listed)
        {
            const key = `${one.kind}\t${one.site}`;
            const was = all.get(key);
            all.set(key, was
                ? { ...was, count: was.count + one.count, bytes: was.bytes + one.bytes }
                : { ...one });
        }
    }
    return [...all.values()].sort((a, b)=>b.bytes - a.bytes);
}

function main(){
    const args = process.argv.slice(2);
    const at = args.indexOf('--out');
    const report = at < 0 ? join(ROOT, 'tools/run/reports/copy-guard.txt') : resolve(args[at + 1]);
    const named = args.filter((arg, i)=>!arg.startsWith('--') && args[i - 1] !== '--out');
    const status = join(ROOT, 'tools/run/reports/test-progress.txt');
    mkdirSync(dirname(status), { recursive: true });
    mkdirSync(dirname(report), { recursive: true });
    const chosen = (named.length > 0 ? named : DEFAULT)
        .flatMap(pattern=>globSync(pattern, { cwd: ROOT })).sort();
    const out = mkdtempSync(join(tmpdir(), 'copy-guard-'));
    /** @type {string[]} */
    const failures = [];
    let tests = 0;
    try
    {
        for (let first = 0; first < chosen.length; first += PART)
        {
            const part = chosen.slice(first, first + PART);
            const last = first + part.length;
            const stage = `copy guard, files ${first + 1}-${last} of ${chosen.length}`;
            const done = runTests({ files: part, cwd: ROOT, statusFile: status, stage,
                limitMs: FILE_LIMIT_MS, nodeArgs: ['--import', WORKSPACE, '--import', GUARD],
                env: { BOTTLIFY_COPY_GUARD_OUT: out } });
            failures.push(...done.failures);
            tests += done.pass + done.fail;
        }
        const sites = gather(out);
        const lines = [
            `copy guard: ${chosen.length} test files, ${tests} tests, ${failures.length} failed;`
                + ` ${sites.length} sites, the most bytes first`,
            ...sites.map(one=>`${(one.bytes / 1024).toFixed(0).padStart(9)} KiB`
                + ` ${String(one.count).padStart(9)} x  ${one.kind.padEnd(38)} ${one.site}`),
            ...failures.length === 0 ? [] : ['', 'failed while it ran:', ...failures],
        ];
        writeFileSync(report, `${lines.join('\n')}\n`);
        console.log(`${lines[0]} - ${report}`);
    }
    finally
    {
        rmSync(out, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    main();
}
