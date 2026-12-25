/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A set of test files run by `node --test` under the progress reporter
 * (test-progress.mjs), which names every failure where it happened and keeps
 * the run's state in `$statusFile.<pid>.json` until its end. A test that fails is reported and the
 * run goes on; if the runner itself dies, the files it was running are
 * reported as failed with that cause, and the files not yet run are run by a
 * new runner - a run always reaches its end and says what failed and where.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { relative, resolve } from 'node:path';

/**
 * @typedef {{ began: number, done: [string, number, boolean][], pass: number, fail: number,
 *     skipped: number, long: [string, number][], failures: string[],
 *     running?: string[] }} RunState
 *     long: every test longer than 30 s, by its place and name
 */

const REPORTER = new URL('./test-progress.mjs', import.meta.url).href;
const PRELOAD = new URL('./test-preload.mjs', import.meta.url).href;
/** How long one file's tests may take together. */
const FILE_MS = 1_800_000;
/** What Windows takes on a command line is 32767 characters: the files of one runner there. */
const LINE = process.platform === 'win32' ? 28_000 : Infinity;

/** The first of the files a command line holds. @param {string[]} files @param {number} line */
export function fitting(files, line = LINE){
    let length = 0;
    const end = files.findIndex(file=>(length += file.length + 3) > line);
    return end < 0 ? files : files.slice(0, Math.max(1, end));
}

/**
 * @param {{ files: string[], cwd: string, root?: string, statusFile: string, stage: string,
 *     nodeArgs?: string[], limitMs?: number, concurrency?: number,
 *     env?: Record<string, string> }} set
 *     `root`: what files are named from, the `cwd` by default
 * @returns {RunState} what the run did, failures by place
 */
export function runTests(set){
    const { files, cwd, root = cwd, statusFile, stage, nodeArgs = [], limitMs = 30_000, concurrency,
        env = {} } = set;
    // This run's own: two runs in one tree share the line to look at, never the verdict.
    const stateFile = `${statusFile}.${process.pid}.json`;
    rmSync(stateFile, { force: true });
    /** @param {string} file */
    const key = file=>relative(cwd, resolve(cwd, file)).replaceAll('\\', '/');
    // A runner started from inside a test would report to that test, not run its own
    // reporters: it is started as a runner of its own.
    const outer = { ...process.env };
    delete outer.NODE_TEST_CONTEXT;
    let left = files;
    for (;;)
    {
        const now = fitting(left);
        const run = spawnSync(process.execPath, [...nodeArgs, '--import', PRELOAD, '--test',
            // A whole file's, in the runner: a test's own limit is the reporter's to hold.
            `--test-timeout=${Math.max(limitMs, FILE_MS)}`,
            ...concurrency === undefined ? [] : [`--test-concurrency=${concurrency}`],
            '--test-reporter=dot', '--test-reporter-destination=stdout',
            `--test-reporter=${REPORTER}`, '--test-reporter-destination=stderr',
            ...now],
        { cwd, stdio: ['ignore', 'ignore', 'inherit'], env: { ...outer, ...env,
            TEST_PROGRESS_FILE: statusFile, TEST_PROGRESS_STATE: stateFile,
            TEST_PROGRESS_ROOT: root,
            TEST_PROGRESS_TOTAL: String(files.length),
            TEST_PROGRESS_STAGE: stage, TEST_PROGRESS_LIMIT_MS: String(limitMs) } });
        /** @type {RunState} */
        const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8'))
            : { began: Date.now(), done: [], pass: 0, fail: 0, skipped: 0, long: [],
                failures: [] };
        const finished = new Set(state.done.map(([file])=>key(file)));
        const remaining = now.filter(file=>!finished.has(key(file)));
        // node --test exits 0 or 1 when it has run every file; anything else, or
        // files it never finished, is the runner itself gone.
        if ((run.status === 0 || run.status === 1) && remaining.length === 0)
        {
            left = left.slice(now.length);
            if (left.length === 0)
            {
                rmSync(stateFile, { force: true });
                return state;
            }
            continue;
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
            rmSync(stateFile, { force: true });
            return state;
        }
    }
}
