/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * No place of core or cork asks a view of a whole memory for its `length`, which V8 13.6
 * takes for a negative number from 2 GiB on (`view-lengths.mjs`): shown on V8 itself, then
 * looked for in real runs of the engine.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const GUARD = pathToFileURL(join(ROOT, 'tools/lib/view-lengths.mjs')).href;
/** Cellar's own, mended there: `zero` refuses aloud, a name is not found. */
const CELLAR = /^cellar\//;

/** @param {(dir: string) => void} body */
function inDirectory(body){
    const dir = mkdtempSync(join(tmpdir(), 'view-lengths-'));
    try
    {
        body(dir);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

test('a view grown past 2 GiB is asked its end right by byteLength, whatever compiled it', t=>{
    // Compiled by V8's middle compiler while the view was short, then asked of a long one.
    const program = `
        const memory = new WebAssembly.Memory({ initial: 1, maximum: 49152, shared: true });
        memory.grow(49151);
        const wrong = {};
        for (const [name, make] of Object.entries({
            length: ()=>{ let v; return { see(n){ v = new Uint8Array(memory.buffer, 0, n); },
                inside: at=>(at < v.length ? 1 : 0) }; },
            byteLength: ()=>{ let v; return { see(n){ v = new Uint8Array(memory.buffer, 0, n); },
                inside: at=>(at < v.byteLength ? 1 : 0) }; } }))
        {
            const { see, inside } = make();
            see(2 ** 29);
            %PrepareFunctionForOptimization(inside);
            for (let i = 0; i < 1000; i++) inside(199628160 + i);
            %OptimizeMaglevOnNextCall(inside);
            inside(199628160);
            if (!%ActiveTierIsMaglev(inside)) throw new Error('not compiled');
            see(2 ** 31);
            wrong[name] = 0;
            for (let i = 0; i < 1000; i++) wrong[name] += 1 - inside(199628160 + i);
        }
        console.log(JSON.stringify(wrong));`;
    const run = spawnSync(process.execPath, ['--allow-natives-syntax', '--maglev',
        '--no-lazy-feedback-allocation', '-e', program], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const wrong = JSON.parse(run.stdout);
    // Not held: a later V8 answers it right, and the rule may then go.
    t.diagnostic(`V8 ${process.versions.v8}: ${wrong.length} of 1000 wrong by length`);
    assert.equal(wrong.byteLength, 0);
});

test('the guard names the function that asked, and nothing of a short view or of byteLength', ()=>{
    inDirectory(dir=>{
        const out = join(dir, 'sites.txt');
        const source = join(dir, 'modules', 'core', 'src');
        mkdirSync(source, { recursive: true });
        const script = join(source, 'sample.mjs');
        writeFileSync(script, `const long = new Uint8Array(0x4000000), short = new Uint8Array(9);
            function asks(){ return long.length; }
            function askedRight(){ return long.byteLength + short.length; }
            asks(); asks(); askedRight();`);
        const run = spawnSync(process.execPath, ['--import', GUARD, script], { encoding: 'utf8',
            env: { ...process.env, BOTTLIFY_VIEW_LENGTHS: out } });
        assert.equal(run.status, 0, run.stderr);
        assert.equal(readFileSync(out, 'utf8'), 'modules/core/sample.mjs:asks\n');
    });
});

/** Runs that reach views of the whole memory: other executors, a child on the graphics worker. */
const RUNS = ['src/executors-functions.itest.js', 'src/process-worker.itest.js'];
const NAMED = 'on one executor is taken|draws on the run\'s graphics worker';

/**
 * A module loaded beside the guard into each process of a run and each worker, under core's
 * name, which asks a long view for its length: found, it shows that the guard sees there.
 */
const PLANTED = `import { isMainThread } from 'node:worker_threads';
    const long = new Uint8Array(0x4000000);
    function inTheTests(){ return long.length; }
    function inAWorker(){ return long.length; }
    if (!isMainThread) inAWorker(); else if (process.env.NODE_TEST_CONTEXT) inTheTests();`;

test('no place of core or cork asks a view of a whole memory for its length', ()=>{
    inDirectory(dir=>{
        const out = join(dir, 'sites.txt');
        const source = join(dir, 'modules/core/src');
        mkdirSync(source, { recursive: true });
        const planted = join(source, 'planted.mjs');
        writeFileSync(planted, PLANTED);
        const run = spawnSync(process.execPath, ['--import', GUARD,
            '--import', pathToFileURL(planted).href,
            '--import', '../cork/src/testing/workspace.preload.js', '--test',
            `--test-name-pattern=${NAMED}`, ...RUNS],
        { encoding: 'utf8', cwd: join(ROOT, 'modules/core'),
            // A runner started by a runner answers in its parent's format unless it is not told.
            env: { ...process.env, NODE_TEST_CONTEXT: undefined, BOTTLIFY_VIEW_LENGTHS: out } });
        assert.equal(run.status, 0, run.stdout.slice(-4000));
        assert.match(run.stdout, /^. pass 2$/m, 'both ran');
        const sites = [...new Set(existsSync(out) ? readFileSync(out, 'utf8').trim().split('\n')
            : [])];
        // Cellar's own are mended there. The two planted are the guard's proof of sight.
        assert.deepEqual(sites.filter(site=>!CELLAR.test(site)).sort(),
            ['modules/core/planted.mjs:inAWorker', 'modules/core/planted.mjs:inTheTests'],
            'ask byteLength, or hold a number of your own');
    });
});
