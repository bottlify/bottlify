/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A set of test files run by one `node --test` under the progress reporter
 * (test-progress.mjs), which says which file runs and for how long: a run that
 * stops shows where.
 */

import { rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

/**
 * @param {{ files: string[], cwd: string, statusFile: string, stage: string,
 *     nodeArgs?: string[], timeoutMs: number, stuckMs?: number,
 *     env?: Record<string, string> }} set
 * @returns {boolean} whether every test passed
 */
export function runTests(set){
    const { files, cwd, statusFile, stage, nodeArgs = [], timeoutMs, stuckMs = 120_000,
        env = {} } = set;
    rmSync(`${statusFile}.json`, { force: true });
    const run = spawnSync(process.execPath, [...nodeArgs, '--test', `--test-timeout=${timeoutMs}`,
        '--test-reporter=dot', '--test-reporter-destination=stdout',
        '--test-reporter=./tools/lib/test-progress.mjs', '--test-reporter-destination=stderr',
        ...files],
    { cwd, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, ...env,
        TEST_PROGRESS_FILE: statusFile, TEST_PROGRESS_TOTAL: String(files.length),
        TEST_PROGRESS_STAGE: stage, TEST_PROGRESS_STUCK_MS: String(stuckMs) } });
    return run.status === 0;
}
