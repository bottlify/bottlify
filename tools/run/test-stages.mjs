#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The checks before main, in their order - lint, unit tests, integration tests -
 * with one line that says how far the run is (tools/lib/test-progress.mjs):
 * files done of all, tests passed and failed, the files running now and for
 * how long, a file past `--stuck` seconds named STUCK. The line is rewritten in
 * `tools/run/reports/test-progress.txt` every few seconds, so the run's state is
 * there to read while it runs; each stage ends with its slowest files.
 *
 *     node tools/run/test-stages.mjs [lint] [unit] [integration] [--stuck 120]
 *
 * With no stage named it runs all three, stopping at the first that fails.
 */

import { globSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const STATUS = join(ROOT, 'tools/run/reports/test-progress.txt');
const REPORTER = './tools/lib/test-progress.mjs';

/** The test sets of each stage: [glob, per-test timeout ms], as the packages' scripts run them. */
const STAGES = {
    unit: [
        ['modules/core/src/**/*.test.js', 1_200_000], ['modules/core/scripts/**/*.test.js', 1_200_000],
        ['modules/core/test/**/*.test.js', 1_200_000], ['modules/cork/src/**/*.test.js', 1_200_000],
        ['modules/networking/**/*.test.js', 1_200_000], ['modules/installer/**/*.test.js', 1_200_000],
        ['tools/**/*.test.js', 60_000],
    ],
    integration: [
        ['modules/core/src/**/*.itest.js', 1_200_000], ['modules/cork/src/**/*.itest.js', 1_800_000],
    ],
};

/** @param {string} text */
const status = text=>{
    mkdirSync(join(ROOT, 'tools/run/reports'), { recursive: true });
    writeFileSync(STATUS, `${text}\n`);
};

/**
 * One stage's sets, run one after another under the progress reporter.
 *
 * @param {'unit' | 'integration'} stage @param {number} stuckMs
 * @returns {boolean} whether every test passed
 */
function runTests(stage, stuckMs){
    let ok = true;
    for (const [pattern, timeout] of STAGES[stage])
    {
        const files = globSync(pattern, { cwd: ROOT })
            .filter(file=>!file.includes('node_modules'));
        if (files.length === 0)
        {
            continue;
        }
        const run = spawnSync(process.execPath, ['--test', `--test-timeout=${timeout}`,
            '--test-reporter=dot', '--test-reporter-destination=stdout',
            `--test-reporter=${REPORTER}`, '--test-reporter-destination=stderr', ...files],
        { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env,
            TEST_PROGRESS_FILE: STATUS, TEST_PROGRESS_TOTAL: String(files.length),
            TEST_PROGRESS_STAGE: `${stage} ${pattern}`,
            TEST_PROGRESS_STUCK_MS: String(stuckMs) } });
        ok &&= run.status === 0;
    }
    return ok;
}

function main(){
    const args = process.argv.slice(2);
    const at = args.indexOf('--stuck');
    const stuckMs = (at < 0 ? 120 : Number(args[at + 1])) * 1000;
    const named = args.filter((arg, i)=>!arg.startsWith('--') && args[i - 1] !== '--stuck');
    const stages = named.length > 0 ? named : ['lint', 'unit', 'integration'];
    for (const stage of stages)
    {
        if (stage === 'lint')
        {
            status('[lint] running eslint --max-warnings 0');
            console.error('[lint] running eslint --max-warnings 0');
            const lint = spawnSync('npm', ['run', 'lint'], { cwd: ROOT, stdio: 'inherit',
                shell: true });
            status(`[lint] ${lint.status === 0 ? 'clean' : 'FAILED'}`);
            if (lint.status !== 0)
            {
                process.exitCode = 1;
                return;
            }
        }
        else if (stage === 'unit' || stage === 'integration')
        {
            if (!runTests(stage, stuckMs))
            {
                console.error(`[${stage}] FAILED - stopping`);
                process.exitCode = 1;
                return;
            }
        }
        else
        {
            throw new Error(`test-stages: no stage '${stage}' (lint, unit, integration)`);
        }
    }
}

main();
