#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The tests JavaScriptCore, Safari's engine, may answer otherwise than V8, run on it under Bun:
 * every test of the tree whose name says it keeps a NaN's bits, or holds on Safari's engine too
 * (`NAMED`), each in a process of its own. JavaScriptCore loses a NaN's bits in a JavaScript
 * number only until it has compiled the code, some hundreds of calls, so what is run here is run
 * cold: nothing else of the file runs before it. What it loses once compiled, the test itself
 * runs hot.
 *
 *     node tools/run/test-jsc.mjs [<test file> ...]
 *
 * Bun is a tool of this gate alone, not a dependency: found on the PATH or named by BUN.
 * Without it nothing is measured, and that is a failure.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

/** What a test's name says to be run here: either. */
export const NAMED = ['keeps a NaN\'s bits', 'on Safari\'s engine too'];
const WORKSPACE = join(REPO_ROOT, 'modules/cork/src/testing/workspace.preload.js');
const AS_NODE = join(REPO_ROOT, 'tools/run/jsc.preload.mjs');
const LIMIT_MS = 120_000;

/**
 * The names of a file's tests that are run here, as its source writes them.
 *
 * @param {string} source
 */
export function namedTests(source){
    return [...source.matchAll(/^test\((['"])((?:\\.|(?!\1).)*)\1/gm)]
        .map(match=>match[2].replace(/\\(.)/g, '$1'))
        .filter(name=>NAMED.some(words=>name.includes(words)));
}

/**
 * Whether one test passed: Bun ends well where no test has the name too.
 *
 * @param {{ status: number | null, output: string }} run
 */
export const passed = ({ status, output })=>status === 0 && /^\s*1 pass$/m.test(output)
    && /^\s*0 fail$/m.test(output);

if (isMain(import.meta.url))
{
    const bun = process.env.BUN ?? 'bun';
    const version = spawnSync(bun, ['--version'], { encoding: 'utf8' });
    if (version.status !== 0)
    {
        console.error('JavaScriptCore: not measured, Bun is not here (put it on the PATH, or name'
            + ' it by BUN)');
        process.exit(1);
    }
    const given = process.argv.slice(2).map(file=>resolve(file));
    const files = given.length > 0 ? given : execFileSync('git',
        ['ls-files', '--cached', '--others', '--exclude-standard', 'modules/*.test.js',
            'modules/*.itest.js'],
        { cwd: REPO_ROOT, encoding: 'utf8' }).split('\n').filter(Boolean)
        .map(file=>join(REPO_ROOT, file));
    let ran = 0;
    let failed = 0;
    for (const file of files)
    {
        for (const name of namedTests(readFileSync(file, 'utf8')))
        {
            const run = spawnSync(bun, ['test', '--timeout', String(LIMIT_MS), '--preload',
                AS_NODE, '--preload', WORKSPACE, '-t', `${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, file],
            { cwd: REPO_ROOT, encoding: 'utf8', timeout: LIMIT_MS });
            const output = `${run.stdout}${run.stderr}`;
            ran++;
            if (!passed({ status: run.status, output }))
            {
                failed++;
                console.error(`${relative(REPO_ROOT, file)}: ${name}\n${output}`);
            }
        }
    }
    if (ran === 0)
    {
        console.error(`JavaScriptCore: no test's name says it ${NAMED}: nothing was measured`);
    }
    console.log(`JavaScriptCore (Bun ${version.stdout.trim()}): ${ran} tests, ${failed} failed`);
    process.exit(failed > 0 || ran === 0 ? 1 : 0);
}
