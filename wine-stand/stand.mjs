/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Runs Wine's tests on any commit's engine and keeps a file a test, so that a stopped run goes on
 * where it was and a program is read by one parser whatever engine ran it. The tool's own `--child`
 * entry of the tree runs each test; extraction, parsing and the summary are this checkout's.
 *
 *     node wine-stand/stand.mjs <tree> <winetest.exe> <out> [--jobs 3] [--timeout 120]
 *         (--all | <dll>[:<test>,<test>] ...)
 *
 * <tree> is given by its real path: through a link the tool does not know itself for the main
 * program and ends at once. In <out>: json/ (the tool's report of each test), raw/ (what it
 * printed), exe/ (the programs), list/ (each library's tests).
 */

import { fork } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parsePe, rvaToFileOffset } from '../modules/core/src/layers/loader/internal/pe.js';
import { listResources, loadString } from '../modules/core/src/layers/loader/internal/resources.js';
import { parseOutput, summarise, windowsOf } from '../tools/run/wine-tests.mjs';

if (parseInt(process.versions.node, 10) < 24)
{
    throw new Error(`the stand runs on node 24, this is ${process.versions.node}`);
}
const argv = process.argv.slice(2);
/** @param {string} flag @param {string} fallback */
const option = (flag, fallback)=>{
    const at = argv.indexOf(flag);
    return at < 0 ? fallback : argv.splice(at, 2)[1];
};
const jobs = Number(option('--jobs', '3'));
const timeout = Number(option('--timeout', '120'));
const [tree, winetest, given, ...specs] = argv;
const out = resolve(given);
const tool = resolve(tree, 'tools/run/wine-tests.mjs');
const bytes = new Uint8Array(readFileSync(winetest));
const image = parsePe(bytes, { wide: true });
const programs = new Map(listResources(bytes, image).filter(entry=>entry.typeName === 'TESTRES')
    .map(entry=>[String(entry.name).toLowerCase().replace(/_test\.exe$/, ''), entry]));
for (const folder of ['exe', 'raw', 'json', 'list'])
{
    mkdirSync(`${out}/${folder}`, { recursive: true });
}
writeFileSync(`${out}/build.txt`, `${loadString(bytes, image, 1)} ${image.bits}\n`);

/** @param {string} exe @param {string} test @param {object} settings @returns {Promise<any>} */
const run = (exe, test, settings)=>new Promise(done=>{
    const began = performance.now();
    const child = fork(tool, ['--child', exe, test, JSON.stringify(settings)],
        { cwd: tree, execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let output = '';
    let stderr = '';
    /** @type {any} */
    let end = null;
    let killed = false;
    const timer = setTimeout(()=>{
        killed = true;
        child.kill('SIGKILL');
    }, (timeout + 30) * 1000);
    child.stderr?.on('data', chunk=>{
        stderr = (stderr + chunk).slice(-20000);
    });
    child.on('message', (/** @type {any} */ message)=>{
        if (message.type === 'output')
        {
            output += message.text;
        }
        else if (message.type === 'done')
        {
            end = message;
        }
    });
    child.on('exit', (code, signal)=>{
        clearTimeout(timer);
        done({ output, stderr, killed, exitCode: end?.exitCode ?? null, error: end?.error ?? null,
            died: end || killed ? null : `child exited ${signal ?? code}: `
                + stderr.trim().split('\n').slice(-8).join('\n'),
            wallMs: end?.wallMs ?? performance.now() - began,
            unimplemented: end?.unimplemented ?? [], divergences: end?.divergences ?? [],
            missing: end?.missing ?? [], unresolved: end?.unresolved ?? [] });
    });
});

/** @template T @param {T[]} items @param {(item: T) => Promise<void>} use */
const pool = async(items, use)=>{
    let next = 0;
    await Promise.all(Array.from({ length: jobs }, async()=>{
        while (next < items.length)
        {
            await use(items[next++]);
        }
    }));
};

/** @type {[string, string[] | null][]} */
const wanted = specs.includes('--all') ? [...programs.keys()].map(name=>[name, null])
    : specs.map(spec=>[spec.split(':')[0], spec.split(':')[1]?.split(',') ?? null]);
/** @type {Map<string, { library: string, test: string, exe: string, settings: object }[]>} */
const plans = new Map();
await pool(wanted, async([library, tests])=>{
    const entry = programs.get(library);
    if (!entry)
    {
        console.log(`${library}: not in this winetest`);
        return;
    }
    const exe = `${out}/exe/${library}_test.exe`;
    if (!existsSync(exe))
    {
        const at = rvaToFileOffset(image, entry.rva);
        writeFileSync(exe, bytes.slice(at, at + entry.size));
    }
    const settings = { timeout, corkConfig: {}, windows: windowsOf(library) };
    const listed = `${out}/list/${library}.json`;
    if (!tests && !existsSync(listed))
    {
        const result = await run(exe, '--list', settings);
        const { names } = parseOutput(result.output);
        writeFileSync(listed, JSON.stringify({ names, result: names.length ? null : result }));
    }
    const names = tests ?? JSON.parse(readFileSync(listed, 'utf8')).names;
    if (names.length === 0)
    {
        console.log(`${library}: does not start`);
    }
    plans.set(library, names.map((/** @type {string} */ test)=>({ library, test, exe, settings })));
});
const plan = wanted.flatMap(([library])=>plans.get(library) ?? []);
await pool(plan, async({ library, test, exe, settings })=>{
    const name = `${library}@${test}`.replace(/[^\w.+-]/g, '_');
    const file = `${out}/json/${name}.json`;
    if (existsSync(file))
    {
        return;
    }
    const result = await run(exe, test, settings);
    writeFileSync(`${out}/raw/${name}.txt`, result.output);
    const report = { ...summarise(library, test, result), unresolved: result.unresolved,
        stderr: result.stderr.slice(-3000) };
    writeFileSync(`${file}.part`, JSON.stringify(report));
    renameSync(`${file}.part`, file);
    console.log(`${`${library}:${test}`.padEnd(32)} ${report.status.padEnd(15)}`
        + ` executed ${report.executed ?? '-'} failures ${report.failures}`
        + ` ${(report.wallMs / 1000).toFixed(1)} s ${report.error?.message.slice(0, 120) ?? ''}`);
});
