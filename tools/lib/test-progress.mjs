/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A node test reporter that says how far a run is: files done of all, tests
 * passed and failed, the files running now and for how long. A test that runs
 * past its limit has its file's process ended and is said as failed where it is,
 * so the run goes on: a test waiting on a word nobody wakes holds its thread, and
 * no timer inside it - `--test-timeout` either - can end it. It writes one line
 * to `$TEST_PROGRESS_FILE` every few seconds (rewritten whole, so the file is
 * the run's state now) and to its own output at each file's end; at the run's
 * end, the slowest files, and every test longer than 30 s. A failure is said in one
 * line where it happens and then whole, with what its file printed.
 *
 *     node --test --test-reporter=spec --test-reporter-destination=stdout \
 *         --test-reporter=./tools/lib/test-progress.mjs --test-reporter-destination=stderr ...
 *
 * `TEST_PROGRESS_TOTAL` is the number of files (the runner knows it);
 * `TEST_PROGRESS_STAGE` names the stage; `TEST_PROGRESS_LIMIT_MS` is how long a
 * test may run (default 30 000); `TEST_PROGRESS_ROOT` is what files are named from
 * (default the working directory). Its counts are left in
 * `TEST_PROGRESS_STATE` for the runner (tools/lib/test-run.mjs).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { inspect } from 'node:util';

const FILE = process.env.TEST_PROGRESS_FILE;
const STATE = process.env.TEST_PROGRESS_STATE ?? null;
const TOTAL = Number(process.env.TEST_PROGRESS_TOTAL ?? 0);
const STAGE = process.env.TEST_PROGRESS_STAGE ?? 'tests';
const LIMIT = Number(process.env.TEST_PROGRESS_LIMIT_MS ?? 30_000);
const ROOT = process.env.TEST_PROGRESS_ROOT ?? process.cwd();
/** A test this long is named at the run's end: it is one to cut into parts. */
const LONG_MS = 30_000;
/** Of what a failure says, the lines shown; of what its file printed, the characters. */
const WHY_LINES = 60;
const PRINTED = 4000;

/** @param {number} ms */
const clock = ms=>{
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
};

/** @param {string | undefined} file */
const named = file=>(file ? relative(ROOT, file).replaceAll('\\', '/') : '?');

/**
 * The processes this runner started for its files, each with the file it runs
 * (the last word of its command line, as `named` says it). A file's process
 * that waits on a word nobody wakes never flushes what it reports, so it is
 * found here, by the system, not by its events.
 *
 * @returns {{ pid: number, file: string }[]}
 */
function fileProcesses(){
    const rows = process.platform === 'win32'
        ? execFileSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process'
            + ` -Filter 'ParentProcessId=${process.pid}' | ForEach-Object {`
            + ' "$($_.ProcessId) $($_.CommandLine)" }'], { encoding: 'utf8' }).split('\n')
        : execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' }).split('\n')
            .map(row=>row.trim().split(/\s+/))
            .filter(([, parent])=>parent === String(process.pid))
            .map(([pid, , ...args])=>`${pid} ${args.join(' ')}`);
    return rows.map(row=>row.trim().split(/\s+/)).filter(words=>words.length > 1)
        .map(words=>({ pid: Number(words[0]),
            file: words[words.length - 1].replace(/^"|"$/g, '').replaceAll('\\', '/') }));
}

/** @param {number} pid */
function endProcess(pid){
    if (process.platform === 'win32')
    {
        execFileSync('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore' });
    }
    else
    {
        process.kill(pid, 'SIGKILL');
    }
}

/**
 * @param {AsyncIterable<{ type: string, data: any }>} source
 * @returns {AsyncGenerator<string>}
 */
export default async function* progress(source){
    const state = STATE;
    /**
     * @type {{ began: number, done: [string, number, boolean][], pass: number, fail: number,
     *     skipped: number, long: [string, number][], failures: string[] }}
     */
    const before = state && existsSync(state) ? JSON.parse(readFileSync(state, 'utf8'))
        : { began: Date.now(), done: [], pass: 0, fail: 0, skipped: 0, long: [], failures: [] };
    const { began, failures, long } = before;
    /** What each running file printed last. @type {Map<string, string>} */
    const printed = new Map();
    /** The files a failure was said of. @type {Set<string>} */
    const failing = new Set();
    /** The files ended for their silence. @type {Set<string>} */
    const ended = new Set();
    /**
     * A failure in one line, kept, and then whole.
     *
     * @param {string} where @param {any} error
     */
    const failed = (where, error)=>{
        fail++;
        const cause = error?.cause ?? error;
        // `inspect`, not `String`: an error that came across a process may have no prototype.
        const failure = `FAIL ${where} - ${(typeof cause?.message === 'string' ? cause.message
            : inspect(cause ?? '?'))
            .split('\n')[0].slice(0, 300)}`;
        failures.push(failure);
        write();
        const whole = inspect(cause, { depth: 8 }).split('\n');
        return `${failure}\n${whole.slice(0, WHY_LINES).map(each=>`    ${each}\n`).join('')}${
            whole.length > WHY_LINES ? `    ... ${whole.length - WHY_LINES} lines more\n` : ''}`;
    };
    /** @type {Map<string, number>} */
    const running = new Map();
    // Each running file's test now and when its last test began or ended: a test
    // is past its limit when nothing happened in its file for that long.
    /** @type {Map<string, { at: number, place: string }>} */
    const current = new Map();
    const done = before.done;
    let pass = before.pass;
    let fail = before.fail;
    let skipped = before.skipped;
    const line = ()=>{
        const now = Date.now();
        const files = TOTAL > 0 ? `${done.length}/${TOTAL} files` : `${done.length} files`;
        const busy = [...running].sort((a, b)=>a[1] - b[1]).slice(0, 3)
            .map(([file, since])=>`${named(file)} ${clock(now - since)}`);
        return `[${STAGE}] ${files}, tests ${pass} pass ${fail} fail`
            + `${skipped > 0 ? ` ${skipped} skipped` : ''}, ${clock(now - began)}`
            + (busy.length > 0 ? ` | running: ${busy.join(', ')}` : '');
    };
    // The state for the runner as well as the line: what was done and what ran
    // when it was written, so a runner that dies still says where.
    const write = ()=>{
        if (!FILE || !STATE)
        {
            return;
        }
        try
        {
            const listed = failures.length === 0 ? ''
                : `\nfailed (${failures.length}):\n${failures.slice(-20).join('\n')}`;
            writeFileSync(FILE, `${line()}${listed}\n`);
            writeFileSync(STATE, JSON.stringify({ began, done, pass, fail,
                skipped, long, failures, running: [...running.keys()] }));
        }
        catch {
            // A status file that cannot be written loses the view, not the run.
        }
    };
    const timer = setInterval(write, 5000);
    timer.unref();
    // A file begun, or a test begun or ended in it, is activity; nothing for longer than the
    // limit is a test past it.
    const watch = setInterval(()=>{
        const now = Date.now();
        const silent = [...running].filter(([path, since])=>
            now - Math.max(since, current.get(path)?.at ?? 0) > LIMIT).map(([path])=>path);
        if (silent.length === 0)
        {
            return;
        }
        let processes;
        try
        {
            processes = fileProcesses();
        }
        catch {
            return; // the system could not list them now; the next look will
        }
        for (const { pid, file } of processes)
        {
            // Any other child is none of these: one that ended may be listed for a while yet.
            const path = silent.find(one=>one.replaceAll('\\', '/').endsWith(file));
            if (path === undefined || ended.has(path))
            {
                continue;
            }
            ended.add(path);
            failing.add(path);
            fail++;
            const test = current.get(path);
            const place = test?.place ?? `${named(path)}:? a test it had not reported`;
            const failure = `FAIL ${place} - ran past ${Math.round(LIMIT / 1000)} s;`
                + ' its process was ended';
            failures.push(failure);
            process.stderr.write(`${failure}\n`);
            write();
            try
            {
                endProcess(pid);
            }
            catch {
                // It ended by itself meanwhile.
            }
        }
    }, Math.max(1000, Math.min(10_000, LIMIT / 3)));
    watch.unref();
    try
    {
        for await (const { type, data } of source)
        {
            if ((type === 'test:stdout' || type === 'test:stderr') && data.file)
            {
                // Its file is named as on the command line, every other event's whole.
                const file = resolve(data.file);
                printed.set(file, `${printed.get(file) ?? ''}${data.message}`.slice(-PRINTED));
            }
            // These two come as it happens. The rest wait until the files before are over, and
            // by them a file at work beside a slow one had been silent for minutes.
            if ((type !== 'test:dequeue' && type !== 'test:complete') || !data.file)
            {
                continue;
            }
            // The file being run: `data.file` is where the test is written, a helper's too.
            const file = data.entryFile ?? data.file;
            const whole = data.nesting === 0 && resolve(data.name) === file;
            const place = `${named(data.file)}:${data.line ?? '?'} ${data.name}${
                data.file === file ? '' : ` (run by ${named(file)})`}`;
            if (type === 'test:dequeue')
            {
                if (whole)
                {
                    running.set(file, Date.now());
                }
                else
                {
                    current.set(file, { at: Date.now(), place });
                }
                continue;
            }
            const { passed, duration_ms: ms = 0, error, type: kind } = data.details;
            current.set(file, { at: Date.now(), place });
            if (!whole)
            {
                if (kind === 'suite')
                {
                    continue;
                }
                if (ms > LONG_MS)
                {
                    long.push([place, ms]);
                }
                if (data.skip !== undefined && data.skip !== false)
                {
                    skipped++;
                }
                else if (passed)
                {
                    pass++;
                }
                else
                {
                    failing.add(file);
                    yield failed(place, error);
                }
                continue;
            }
            // A file that failed with no test of it failing: its process ended, or never began.
            if (!passed && !failing.has(file))
            {
                yield failed(`${named(file)}:? the file itself`, `its process ended (${
                    error?.signal ?? `exit ${error?.exitCode ?? '?'}`}) with no test failing`);
            }
            if (!passed && printed.has(file))
            {
                yield `  printed by ${named(file)}:\n${printed.get(file)}\n`;
            }
            printed.delete(file);
            running.delete(file);
            current.delete(file);
            done.push([file, ms, passed]);
            write();
            yield `${line()}\n`;
        }
    }
    finally
    {
        clearInterval(timer);
        clearInterval(watch);
        write();
    }
    const slowest = done.sort((a, b)=>b[1] - a[1]).slice(0, 15)
        .map(([file, ms, success])=>`  ${clock(ms).padStart(7)}  ${success ? '' : 'FAILED '}`
            + named(file));
    const cut = long.sort((a, b)=>b[1] - a[1])
        .map(([test, ms])=>`  ${clock(ms).padStart(7)}  ${test}\n`).join('');
    yield `[${STAGE}] done: ${line()}\nslowest files:\n${slowest.join('\n')}\n${
        cut && `tests longer than ${LONG_MS / 1000} s:\n${cut}`}`;
}
