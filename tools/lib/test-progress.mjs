/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A node test reporter that says how far a run is: files done of all, tests
 * passed and failed, the files running now and for how long, and a file past
 * its time named as stuck. It writes one line to `$TEST_PROGRESS_FILE` every
 * few seconds (rewritten whole, so the file is the run's state now) and to its
 * own output at each file's end; at the run's end, every file's time, slowest
 * first.
 *
 *     node --test --test-reporter=spec --test-reporter-destination=stdout \
 *         --test-reporter=./tools/lib/test-progress.mjs --test-reporter-destination=stderr ...
 *
 * `TEST_PROGRESS_TOTAL` is the number of files (the runner knows it);
 * `TEST_PROGRESS_STAGE` names the stage; `TEST_PROGRESS_STUCK_MS` is when a
 * file counts as stuck (default 120 000). Its counts at the end are left in
 * `$TEST_PROGRESS_FILE.json` for the runner (tools/lib/test-run.mjs).
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';

const FILE = process.env.TEST_PROGRESS_FILE;
const TOTAL = Number(process.env.TEST_PROGRESS_TOTAL ?? 0);
const STAGE = process.env.TEST_PROGRESS_STAGE ?? 'tests';
const STUCK = Number(process.env.TEST_PROGRESS_STUCK_MS ?? 120_000);

/** @param {number} ms */
const clock = ms=>{
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
};

/** @param {string | undefined} file */
const named = file=>(file ? relative(process.cwd(), file).replaceAll('\\', '/') : '?');

/**
 * @param {AsyncIterable<{ type: string, data: any }>} source
 * @returns {AsyncGenerator<string>}
 */
export default async function* progress(source){
    const state = FILE ? `${FILE}.json` : null;
    /**
     * @type {{ began: number, done: [string, number, boolean][], pass: number, fail: number,
     *     failures: string[] }}
     */
    const before = state && existsSync(state) ? JSON.parse(readFileSync(state, 'utf8'))
        : { began: Date.now(), done: [], pass: 0, fail: 0, failures: [] };
    const { began, failures } = before;
    /** @type {Map<string, number>} */
    const running = new Map();
    const done = before.done;
    let pass = before.pass;
    let fail = before.fail;
    const line = ()=>{
        const now = Date.now();
        const files = TOTAL > 0 ? `${done.length}/${TOTAL} files` : `${done.length} files`;
        const busy = [...running].sort((a, b)=>a[1] - b[1]).slice(0, 3)
            .map(([file, since])=>`${named(file)} ${clock(now - since)}`
                + (now - since > STUCK ? ' STUCK' : ''));
        return `[${STAGE}] ${files}, tests ${pass} pass ${fail} fail, ${clock(now - began)}`
            + (busy.length > 0 ? ` | running: ${busy.join(', ')}` : '');
    };
    // The state for the runner as well as the line: what was done and what ran
    // when it was written, so a runner that dies still says where.
    const write = ()=>{
        if (!FILE)
        {
            return;
        }
        try
        {
            const listed = failures.length === 0 ? ''
                : `\nfailed (${failures.length}):\n${failures.slice(-20).join('\n')}`;
            writeFileSync(FILE, `${line()}${listed}\n`);
            writeFileSync(`${FILE}.json`, JSON.stringify({ began, done, pass, fail, failures,
                running: [...running.keys()] }));
        }
        catch {
            // A status file that cannot be written loses the view, not the run.
        }
    };
    const timer = setInterval(write, 5000);
    timer.unref();
    try
    {
        for await (const event of source)
        {
            const { type, data } = event;
            if (type === 'test:start' && data.nesting === 0 && data.file && !running.has(data.file))
            {
                running.set(data.file, Date.now());
            }
            else if ((type === 'test:pass' || type === 'test:fail') && data.details?.type === 'test'
                && !(data.nesting === 0 && data.file && data.name === data.file))
            {
                if (type === 'test:pass')
                {
                    pass++;
                }
                else
                {
                    fail++;
                    // Where it failed and why, in one line, as it happens.
                    const error = data.details?.error;
                    const why = String(error?.cause?.message ?? error?.message ?? error ?? '?')
                        .split('\n')[0].slice(0, 300);
                    const failure = `FAIL ${named(data.file)}:${data.line ?? '?'} ${data.name}`
                        + ` - ${why}`;
                    failures.push(failure);
                    write();
                    yield `${failure}\n`;
                }
            }
            else if (type === 'test:summary' && data.file)
            {
                const since = running.get(data.file) ?? Date.now();
                running.delete(data.file);
                done.push([data.file, Date.now() - since, data.success]);
                write();
                yield `${line()}\n`;
            }
        }
    }
    finally
    {
        clearInterval(timer);
        write();
    }
    const slowest = done.sort((a, b)=>b[1] - a[1]).slice(0, 15)
        .map(([file, ms, success])=>`  ${clock(ms).padStart(7)}  ${success ? '' : 'FAILED '}`
            + named(file));
    yield `[${STAGE}] done: ${line()}\nslowest files:\n${slowest.join('\n')}\n`;
}
