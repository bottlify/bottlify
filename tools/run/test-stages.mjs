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
import { runTests } from '../lib/test-run.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const STATUS = join(ROOT, 'tools/run/reports/test-progress.txt');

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
 * @returns {string[]} every failure, where it happened
 */
function runStage(stage, stuckMs){
    /** @type {string[]} */
    const failures = [];
    for (const [pattern, timeout] of STAGES[stage])
    {
        const files = globSync(pattern, { cwd: ROOT })
            .filter(file=>!file.includes('node_modules'));
        if (files.length > 0)
        {
            failures.push(...runTests({ files, cwd: ROOT, statusFile: STATUS,
                stage: `${stage} ${pattern}`, timeoutMs: timeout, stuckMs }).failures);
        }
    }
    return failures;
}

function main(){
    const args = process.argv.slice(2);
    const at = args.indexOf('--stuck');
    const stuckMs = (at < 0 ? 120 : Number(args[at + 1])) * 1000;
    const named = args.filter((arg, i)=>!arg.startsWith('--') && args[i - 1] !== '--stuck');
    const stages = named.length > 0 ? named : ['lint', 'unit', 'integration'];
    /** @type {string[]} */
    const report = [];
    // Every stage runs whatever an earlier one found: the run ends with all of it.
    for (const stage of stages)
    {
        if (stage === 'lint')
        {
            status('[lint] running eslint --max-warnings 0');
            console.error('[lint] running eslint --max-warnings 0');
            const lint = spawnSync('npm', ['run', 'lint'], { cwd: ROOT, stdio: 'inherit',
                shell: true });
            report.push(`[lint] ${lint.status === 0 ? 'clean' : 'FAILED (above)'}`);
        }
        else if (stage === 'unit' || stage === 'integration')
        {
            const failures = runStage(stage, stuckMs);
            const verdict = failures.length === 0 ? 'passed' : `${failures.length} failed:`;
            report.push(`[${stage}] ${verdict}`, ...failures.map(line=>`  ${line}`));
        }
        else
        {
            throw new Error(`test-stages: no stage '${stage}' (lint, unit, integration)`);
        }
    }
    const summary = report.join('\n');
    status(summary);
    console.error(summary);
    process.exitCode = report.some(line=>/FAILED|failed:/.test(line)) ? 1 : 0;
}

main();
