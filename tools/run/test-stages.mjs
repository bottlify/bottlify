#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The tests of every package, by stage: the one list of what each stage runs, which the
 * packages' `npm test` and `npm run test:integration` name their part of, and CI with them.
 * One line says how far the run is (tools/lib/test-progress.mjs): files done of all, tests
 * passed, failed and skipped, the files running now and for how long. It is rewritten in
 * `tools/run/reports/test-progress.txt` every few seconds, to be read while it runs. A failure is
 * said whole where it happens and by its place at the end, after the slowest files and every
 * test longer than 30 s. The Cellar the tree stands with is said first, and at the end again
 * where it is not the one needed (tools/lib/cellar-commit.mjs).
 *
 *     node tools/run/test-stages.mjs [lint] [unit] [integration] [core] [cork] [networking]
 *         [installer] [tools] [<folder or test file> ...] [--limit 180] [--rust]
 *
 * With no stage named it runs all three, with no package all of them; each runs whatever
 * the one before it found. A test that says nothing for `--limit` seconds has its file's process
 * ended and is said as failed: waiting on a word nobody wakes, no timer inside it can.
 *
 * With `--rust` a program of core's tests that names no translator has the one in Rust, on the
 * thread that runs it (`cork-emitter.js`): a page's run has that one, Node's the reference in
 * JavaScript. So has a host a test builds itself, and the files whose hosts the Rust made no code
 * in, or that ask for what the JavaScript alone does, are named at the end: green there, they say
 * nothing of the Rust.
 *
 * A path runs the tests under it alone, unit and integration, and none there is a failure.
 * Not by `node --test` itself: that keeps every engine a file made until the file ends
 * (file-views.itest.js: 8 GB so, 1.7 here).
 */

import { existsSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cellarStanding } from '../lib/cellar-commit.mjs';
import { isMain } from '../lib/common.mjs';
import { runTests } from '../lib/test-run.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const REPORTS = join(ROOT, 'tools/run/reports');
/** The slowest test took 79 s beside three others on 4 cores (24.12.2026). */
const LIMIT_S = 180;
/** The workspace a region emitted on the main thread needs. */
const WORKSPACE = ['--import',
    new URL('../../modules/cork/src/testing/workspace.preload.js', import.meta.url).href];

/** Has core's programs translated by the Rust. */
const BY_RUST = ['--import',
    new URL('../../modules/core/src/process/rust-here.preload.js', import.meta.url).href];

/**
 * @typedef {{ cwd: string, nodeArgs?: string[], unit: string[], integration?: string[] }} Tests
 *     the files of each stage, as patterns from `cwd`
 */

/** @type {Record<string, Tests>} */
export const PACKAGES = {
    core: { cwd: 'modules/core', nodeArgs: WORKSPACE,
        unit: ['src/**/*.test.js', 'scripts/**/*.test.js', 'test/**/*.test.js'],
        integration: ['src/**/*.itest.js'] },
    networking: { cwd: 'modules/networking', unit: ['src/**/*.test.js'] },
    installer: { cwd: 'modules/installer', unit: ['src/**/*.test.js'],
        integration: ['src/**/*.itest.js'] },
    cork: { cwd: 'modules/cork', nodeArgs: WORKSPACE, unit: ['src/**/*.test.js'],
        integration: ['src/**/*.itest.js'] },
    tools: { cwd: '.', unit: ['tools/**/*.test.js'] },
};

const STAGES = ['lint', 'unit', 'integration'];

/** @param {string} path */
const rooted = path=>path.replaceAll('\\', '/');

/**
 * What the words of a command line ask for.
 *
 * @param {string[]} args
 * @returns {{ stages: string[], packages: string[], paths: string[], limitMs: number,
 *     byRust: boolean }}
 *     `paths`: from the root, empty for all of a stage
 */
export function asked(args){
    const at = args.indexOf('--limit');
    const limit = at < 0 ? LIMIT_S : Number(args[at + 1]);
    if (!(limit > 0))
    {
        throw new Error(`test-stages: --limit ${args[at + 1]} is no number of seconds`);
    }
    const byRust = args.includes('--rust');
    const given = (at < 0 ? args : args.toSpliced(at, 2)).filter(word=>word !== '--rust');
    /** @param {string} word */
    const isPath = word=>/[/\\]/.test(word) && existsSync(resolve(word));
    const paths = given.filter(isPath).map(word=>rooted(relative(ROOT, resolve(word))));
    const words = given.filter(word=>!isPath(word));
    const unknown = words.find(word=>!STAGES.includes(word) && !(word in PACKAGES));
    if (unknown !== undefined)
    {
        throw new Error(`test-stages: '${unknown}' is no stage (${STAGES.join(', ')}), no`
            + ` package (${Object.keys(PACKAGES).join(', ')}) and no path there is`);
    }
    const stages = STAGES.filter(stage=>words.includes(stage));
    const packages = Object.keys(PACKAGES).filter(name=>words.includes(name));
    const every = paths.length > 0 ? ['unit', 'integration'] : STAGES;
    return { stages: stages.length > 0 ? stages : every, paths,
        packages: packages.length > 0 ? packages : Object.keys(PACKAGES), byRust,
        limitMs: limit * 1000 };
}

/**
 * The files of a package's stage, from its `cwd`: those of `paths` alone, where there are any.
 *
 * @param {string} name @param {string} stage @param {string[]} [paths]
 */
export function filesOf(name, stage, paths = []){
    const { cwd, ...tests } = PACKAGES[name];
    const patterns = stage === 'unit' ? tests.unit : tests.integration ?? [];
    return patterns.flatMap(pattern=>globSync(pattern, { cwd: join(ROOT, cwd) }))
        .filter(file=>!file.includes('node_modules'))
        .filter(file=>paths.length === 0 || paths.some(path=>path === ''
            || `${rooted(join(cwd, file))}/`.startsWith(`${path}/`))).sort();
}

/**
 * What a run says last: a Cellar that is not the one needed above the stages, since their
 * passing says nothing of it. It fails no run: `check-cellar-commit.mjs` is the gate.
 *
 * @param {import('../lib/cellar-commit.mjs').Standing} cellar @param {string[]} report
 */
export const summaryOf = (cellar, report)=>
    [...cellar.state === 'right' ? [] : [cellar.line], ...report].join('\n');

/** @typedef {{ file: string, regions?: 0 | 1, java?: string[] }} HostTold  a line of the pass's
 *     (`modules/core/test/rust-pass/cork-host.js`) */

/**
 * The files whose own hosts were not tried on the Rust, all or some, and why.
 *
 * @param {HostTold[]} told @returns {string[]}
 */
export function untriedOf(told){
    const files = Map.groupBy(told, one=>one.file);
    return [...files].sort(([a], [b])=>(a < b ? -1 : 1)).flatMap(([file, lines])=>{
        const why = [...new Set(lines.flatMap(one=>one.java ?? []))].sort().join(', ');
        const made = lines.some(one=>one.regions === 1);
        return made && why === '' ? [] : [`  ${file}: ${made ? 'some by the JavaScript'
            : why === '' ? 'no code made' : 'by the JavaScript'}${why && ` (${why})`}`];
    });
}

/** @param {string} path @returns {HostTold[]} */
const hostsTold = path=>(existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean)
    .map(line=>JSON.parse(line)) : []);

function main(){
    const { stages, packages, paths, byRust, limitMs } = asked(process.argv.slice(2));
    const cellar = cellarStanding({ root: ROOT });
    console.error(cellar.line);
    mkdirSync(REPORTS, { recursive: true });
    const statusFile = join(REPORTS, 'test-progress.txt');
    const hostsFile = join(REPORTS, 'rust-hosts.jsonl');
    rmSync(hostsFile, { force: true });
    if (byRust)
    {
        process.env.BOTTLIFY_RUST_PASS = hostsFile;
    }
    /** @type {string[]} */
    const report = [];
    let failed = false;
    if (stages.includes('lint'))
    {
        writeFileSync(statusFile, '[lint] running eslint --max-warnings 0\n');
        const lint = spawnSync('npm', ['run', 'lint'],
            { cwd: ROOT, stdio: 'inherit', shell: true });
        failed = lint.status !== 0;
        report.push(`[lint] ${failed ? 'FAILED (above)' : 'clean'}`);
    }
    for (const stage of stages.filter(one=>one !== 'lint'))
    {
        for (const name of packages)
        {
            const files = filesOf(name, stage, paths);
            if (files.length === 0)
            {
                if (paths.length > 0)
                {
                    continue;
                }
                // A package names no patterns for a stage it has not; patterns matching nothing
                // are tests lost.
                if (stage === 'unit' || PACKAGES[name].integration !== undefined)
                {
                    failed = true;
                    report.push(`[${stage} ${name}] FAILED: no test file found`);
                }
                continue;
            }
            const { cwd, nodeArgs: own = [] } = PACKAGES[name];
            const nodeArgs = byRust && name === 'core' ? [...own, ...BY_RUST] : own;
            const { pass, fail, skipped, failures } = runTests({ files, cwd: join(ROOT, cwd),
                root: ROOT, statusFile, stage: `${stage} ${name}`, nodeArgs, limitMs });
            failed ||= failures.length > 0 || fail > 0;
            report.push(`[${stage} ${name}] ${files.length} files, ${pass} pass, ${fail} fail,`
                + ` ${skipped} skipped`, ...failures.map(line=>`  ${line}`));
        }
    }
    const untried = untriedOf(hostsTold(hostsFile));
    untried.length > 0
        && report.push('NOT TRIED ON THE RUST, of the hosts tests build:', ...untried);
    if (report.length === 0)
    {
        failed = true;
        report.push(`FAILED: no test file of ${stages.join(' or ')} under ${paths.join(', ')}`);
    }
    const summary = summaryOf(cellar, report);
    writeFileSync(statusFile, `${summary}\n`);
    console.error(`\n${summary}`);
    process.exitCode = failed ? 1 : 0;
}

if (isMain(import.meta.url))
{
    main();
}
