/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A set of test files run in batches, one `node --test` each, under the
 * progress reporter (test-progress.mjs) counting across them. node's test
 * runner itself dies of "Zone Allocation failed - process out of memory" some
 * 160 files into core's integration set; a batch of a few dozen files never
 * comes near that, and one batch that fails does not end the others.
 */

import { rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

/** Files a batch runs: well under where the runner's own memory gave out. */
export const BATCH_FILES = 40;

/**
 * @param {{ files: string[], cwd: string, statusFile: string, stage: string,
 *     nodeArgs?: string[], timeoutMs: number, stuckMs?: number,
 *     env?: Record<string, string>, captureStdout?: boolean }} set
 * @returns {{ ok: boolean, stdout: string }}
 */
export function runBatches(set){
    const { files, cwd, statusFile, stage, nodeArgs = [], timeoutMs, stuckMs = 120_000,
        env = {}, captureStdout = false } = set;
    rmSync(`${statusFile}.json`, { force: true });
    let ok = true;
    let stdout = '';
    for (let at = 0; at < files.length; at += BATCH_FILES)
    {
        const batch = files.slice(at, at + BATCH_FILES);
        const run = spawnSync(process.execPath, [...nodeArgs, '--test',
            `--test-timeout=${timeoutMs}`,
            `--test-reporter=${captureStdout ? 'spec' : 'dot'}`,
            '--test-reporter-destination=stdout',
            '--test-reporter=./tools/lib/test-progress.mjs', '--test-reporter-destination=stderr',
            ...batch],
        { cwd, stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'inherit'], encoding: 'utf8',
            maxBuffer: 1 << 28, env: { ...process.env, ...env, TEST_PROGRESS_FILE: statusFile,
                TEST_PROGRESS_TOTAL: String(files.length), TEST_PROGRESS_STAGE: stage,
                TEST_PROGRESS_STUCK_MS: String(stuckMs) } });
        ok &&= run.status === 0;
        stdout += run.stdout ?? '';
    }
    return { ok, stdout };
}
