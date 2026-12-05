/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A set of test files run by `node --test` under the progress reporter
 * (test-progress.mjs), which names every failure where it happened and keeps
 * the run's state in `$statusFile.json`. A test that fails is reported and the
 * run goes on; if the runner itself dies, the files it was running are
 * reported as failed with that cause, and the files not yet run are run by a
 * new runner - a run always reaches its end and says what failed and where.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { relative } from 'node:path';

/**
 * @typedef {{ began: number, done: [string, number, boolean][], pass: number, fail: number,
 *     failures: string[], running?: string[] }} RunState
 */

/**
 * @param {{ files: string[], cwd: string, statusFile: string, stage: string,
 *     nodeArgs?: string[], timeoutMs: number, stuckMs?: number, concurrency?: number,
 *     env?: Record<string, string> }} set
 * @returns {RunState} what the run did, failures by place
 */
export function runTests(set){
    const { files, cwd, statusFile, stage, nodeArgs = [], timeoutMs, stuckMs = 120_000,
        concurrency, env = {} } = set;
    const stateFile = `${statusFile}.json`;
    rmSync(stateFile, { force: true });
    /** @param {string} file */
    const key = file=>relative(cwd, file).replaceAll('\\', '/');
    // A runner started from inside a test would report to that test, not run its own
    // reporters: it is started as a runner of its own.
    const outer = { ...process.env };
    delete outer.NODE_TEST_CONTEXT;
    let left = files;
    for (;;)
    {
        const run = spawnSync(process.execPath, [...nodeArgs, '--test',
            `--test-timeout=${timeoutMs}`,
            ...concurrency === undefined ? [] : [`--test-concurrency=${concurrency}`],
            '--test-reporter=dot', '--test-reporter-destination=stdout',
            '--test-reporter=./tools/lib/test-progress.mjs', '--test-reporter-destination=stderr',
            ...left],
        { cwd, stdio: ['ignore', 'ignore', 'inherit'], env: { ...outer, ...env,
            TEST_PROGRESS_FILE: statusFile, TEST_PROGRESS_TOTAL: String(files.length),
            TEST_PROGRESS_STAGE: stage, TEST_PROGRESS_STUCK_MS: String(stuckMs) } });
        /** @type {RunState} */
        const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8'))
            : { began: Date.now(), done: [], pass: 0, fail: 0, failures: [] };
        const finished = new Set(state.done.map(([file])=>key(file)));
        const remaining = left.filter(file=>!finished.has(key(file)));
        // node --test exits 0 or 1 when it has run every file; anything else, or
        // files it never finished, is the runner itself gone.
        if ((run.status === 0 || run.status === 1) && remaining.length === 0)
        {
            return state;
        }
        const crashed = new Set((state.running ?? []).map(key));
        // The runner ended as it ends (0, 1): a file's own process ended without its
        // result. Anything else: the runner itself died.
        const cause = run.status === 0 || run.status === 1
            ? 'its process ended before it reported a result'
            : `the test runner died (${run.signal ?? `exit ${run.status}`}) while it ran this file`;
        const lost = remaining.filter(file=>crashed.has(key(file)));
        for (const file of lost.length > 0 ? lost : remaining.slice(0, 1))
        {
            const failure = `FAIL ${key(file)} - ${cause}`;
            console.error(failure);
            state.failures.push(failure);
            state.done.push([file, 0, false]);
            state.fail++;
        }
        state.running = [];
        writeFileSync(stateFile, JSON.stringify(state));
        const failed = state.failures.slice(-20).join('\n');
        writeFileSync(statusFile, `[${stage}] ${state.done.length}/${files.length} files, tests`
            + ` ${state.pass} pass ${state.fail} fail\nfailed (${state.failures.length}):\n`
            + `${failed}\n`);
        const counted = new Set(state.done.map(([file])=>key(file)));
        left = left.filter(file=>!counted.has(key(file)));
        if (left.length === 0)
        {
            return state;
        }
    }
}
