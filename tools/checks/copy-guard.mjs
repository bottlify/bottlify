#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Does core copy the program's bytes out of guest memory, or pour bytes it made
 * into it, while tests run? Runs node tests under tools/lib/copy-guard.mjs and
 * counts every such copy by the core function that made it, against a baseline
 * (`copy-guard-baseline.json`) that only shrinks: a function that copies more
 * kinds of bytes than the baseline fails, and so does one that copies fewer
 * until `--write` writes the smaller list. What copy-inventory.mjs reads in the
 * code, this sees in the data, through any chain of helpers.
 *
 *     node tools/checks/copy-guard.mjs [--write] [--list] [test files or globs ...]
 *
 * With no files it runs core's integration tests (`modules/core/src/**\/*.itest.js`),
 * which drive the real engine over marked guest memory.
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMain } from '../lib/common.mjs';
import { compare } from './check-guest-access.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const GUARD = pathToFileURL(join(ROOT, 'tools/lib/copy-guard.mjs')).href;
const BASELINE = new URL('./copy-guard-baseline.json', import.meta.url);
const DEFAULT = ['modules/core/src/**/*.itest.js'];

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

/**
 * Sites as the baseline holds them: by file, the kinds each function copies.
 *
 * @param {Site[]} sites
 * @returns {Record<string, Record<string, number>>}
 */
export function byFile(sites){
    /** @type {Record<string, Record<string, number>>} */
    const files = {};
    for (const { site, kind } of sites)
    {
        const [file, fn = ''] = site.split(' ');
        const kinds = files[file] ??= {};
        const key = `${kind} in ${fn || '(top)'}`;
        kinds[key] = 1;
    }
    return files;
}

function main(){
    const args = process.argv.slice(2);
    const files = args.filter(arg=>!arg.startsWith('--'));
    const out = mkdtempSync(join(tmpdir(), 'copy-guard-'));
    try
    {
        // A test past two minutes is stuck, not slow: the run goes on without it.
        const run = spawnSync(process.execPath, ['--import', GUARD, '--test',
            '--test-timeout=120000',
            '--test-reporter=spec', '--test-reporter-destination=stdout',
            '--test-reporter=./tools/lib/test-progress.mjs', '--test-reporter-destination=stderr',
            ...files.length > 0 ? files : DEFAULT],
        { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'],
            env: { ...process.env, BOTTLIFY_COPY_GUARD_OUT: out, TEST_PROGRESS_STAGE: 'copy guard',
                TEST_PROGRESS_FILE: join(ROOT, 'tools/run/reports/test-progress.txt') },
            encoding: 'utf8', maxBuffer: 1 << 28 });
        const summary = String(run.stdout).split('\n').filter(line=>/^ℹ (?:tests|pass|fail)/.test(line));
        console.log(`copy guard: the tests ${summary.join(', ') || '(no summary)'}`);
        const sites = gather(out);
        if (args.includes('--list') || files.length > 0)
        {
            for (const one of sites.slice(0, 60))
            {
                console.log(`${(one.bytes / 1024).toFixed(0).padStart(9)} KiB ${String(one.count)
                    .padStart(8)} x  ${one.kind.padEnd(38)} ${one.site}`);
            }
        }
        if (files.length > 0)
        {
            console.log(`copy guard: ${sites.length} sites (a chosen set: no baseline compared)`);
            return;
        }
        const now = byFile(sites);
        if (args.includes('--write'))
        {
            writeFileSync(BASELINE, `${JSON.stringify({ about: 'Functions of core that copy the'
                + ' program\'s bytes out of guest memory or pour host bytes into it while core\'s'
                + ' integration tests run (copy-guard.mjs). Only shrinks.', files: now },
            null, 1)}\n`);
            console.log(`copy guard: baseline written, ${sites.length} sites`);
            return;
        }
        const { added, stale } = compare(now, JSON.parse(readFileSync(BASELINE, 'utf8')).files);
        for (const line of added)
        {
            console.log(`new copy: ${line}`);
        }
        for (const line of stale)
        {
            console.log(`no longer copies (run --write): ${line}`);
        }
        process.exitCode = added.length > 0 || stale.length > 0 ? 1 : 0;
        const same = process.exitCode ? '' : ', as the baseline';
        console.log(`copy guard: ${sites.length} sites${same}`);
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
